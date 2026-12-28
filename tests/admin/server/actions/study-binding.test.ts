import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import { VolumeReadError } from '@app/server/volume-stream';
import { readerApproval } from '@app/server/studio-readers';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE } from '@app/shared/studio-readers';
import { protectedMatrix } from '../protected-reader-fixture';
import { pilotJobParameter } from '@app/shared/study-calibration';
import type { StudioLaunchHistory } from '@app/shared/studio-launch-history';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { canonicalJsonStringify } from '@app/shared/study-types';
import type {
  StudyArmsPlan,
  StudyClaimsMatrix,
  StudyEnvironmentSpec,
  StudyMetricTemplateSpec,
  StudyPurposeBrief,
  StudyValueCard,
} from '@app/shared/study-types';
import { computeStudyLockDigest, computeValueCardDigest } from '@app/server/studies';
import {
  buildCalibrationArmsPreset,
  buildJobParameters,
  buildParamsSummary,
  validatePrepareRequest,
  validateCalibrationArms,
  computeKnownAnswerParamsSha256,
  computeParamsSha256,
} from '@app/server/actions/broker';
import { ActionConfirmStore } from '@app/server/actions/confirm';
import { registerActionRoutes, type ActionRoutesDeps } from '@app/server/actions/routes';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';
const CAL_SUITE_DIGEST = 'c'.repeat(64);
const ALT_SUITE_DIGEST = 'd'.repeat(64);
const DEFAULT_MODEL = 'anthropic/test_cat.cap_gateway.coding_default';
const ALT_MODEL = 'anthropic/test_cat.cap_gateway.coding_alt';
const CODEX_MODEL = 'openai/test_cat.cap_gateway.coding_default';
const ASTRA_SERVICE = 'test_cat.cap_gateway.coding_astra';
const APPROVER = 'approver@example.com';
const DEFAULT_SUITE = 'suites/smoke.yaml';

const TEST_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Workspace/kit',
  target: 'dev',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://example.databricks.com',
  warehouse: '0123456789abcdef',
  workspaceId: '123',
};

const ENABLED_ACTIONS_ENV = (): AppActionsEnv => ({
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '50',
  dailyUsdCapRaw: '100',
});

const DEFAULT_PRICES_YAML = [
  'claude-sonnet-5-5:',
  '  input: 4.2965',
  '  cache_read: 0.1190',
  '  output: 10.8822',
  '  kind: list',
  '  source: "Databricks list rate"',
].join('\n');

interface SealedFixture {
  study_id: string;
  revision_num: number;
  status: string;
  value_card: StudyValueCard;
  metrics: StudyMetricTemplateSpec[];
  claims_matrix: StudyClaimsMatrix;
  environment: StudyEnvironmentSpec;
  arms_plan: StudyArmsPlan;
  value_card_digest: string;
  study_lock_digest: string;
  purpose_brief: StudyPurposeBrief | null;
  owner_user: string;
  study_locked_by: string;
}

function makeSealedStudy(
  overrides: {
    caseSlugs?: string[];
    study_id?: string;
    revision_num?: number;
    status?: string;
    suite_name?: string;
    job_key?: StudyArmsPlan['job_key'];
    attempts?: number;
    n_concurrent?: number;
    current_model?: string | null;
    candidateModel?: string;
    explicitComponents?: boolean;
    baselineOnly?: boolean;
    tamperStoredLockDigest?: string;
    tamperStoredCardDigest?: string;
  } = {}
): SealedFixture {
  const study_id = overrides.study_id ?? 'study-binding-1';
  const revision_num = overrides.revision_num ?? 3;
  const status = overrides.status ?? 'study_locked';
  const value_card: StudyValueCard = {
    claims: [
      {
        claim_id: 'claim-1',
        claim_text: 'Candidate skill passes fixed-suite schema checks without regressing baseline.',
        estimand: 'fixed_suite',
        pre_registered_claim: 'better',
        margin: 0.05,
        ground_truth_source: 'external_cli_grader',
        ground_truth_ref: 'external-validator-v1',
        falsifier_rule: 'ci_low <= 0 vs current',
        sequence_order: 1,
      },
    ],
    planned_attempts: overrides.attempts ?? 3,
  };
  const metrics: StudyMetricTemplateSpec[] = [];
  const claims_matrix: StudyClaimsMatrix = {
    suite_name: overrides.suite_name ?? DEFAULT_SUITE,
    rows: (overrides.caseSlugs ?? (overrides.suite_name?.startsWith('envs/') ? ['orders'] : [])).map((task_slug) => ({
      claim_id: 'claim-1',
      task_slug,
      origin: 'uploaded',
      work_type: 'reports',
      prompt_goal: 'Check the order totals.',
      gating_reward_rule: 'accuracy == 1',
      claims_covered: ['claim-1'],
      report_only_metrics: [],
    })),
  };
  const environment: StudyEnvironmentSpec = {
    mode: 'default_ubuntu',
  };
  const currentModel = overrides.current_model === undefined ? DEFAULT_MODEL : overrides.current_model;
  const arms_plan: StudyArmsPlan = {
    job_key: overrides.job_key ?? 'cap_harbor_regression',
    attempts: overrides.attempts ?? 3,
    ...(overrides.n_concurrent !== undefined ? { n_concurrent: overrides.n_concurrent } : {}),
    ...(currentModel ? { current_model: currentModel } : {}),
    arms: [
      ...(currentModel ? [{ name: 'current', model: currentModel }] : []),
      { name: 'cand-a', model: overrides.candidateModel ?? ALT_MODEL },
    ],
  };
  if (overrides.explicitComponents) {
    arms_plan.shipped_components = 'none';
    arms_plan.arms = [{ name: 'with-mcp', mcp_servers: 'test_cat.tools.sql' }];
  }
  if (overrides.baselineOnly) {
    value_card.claims[0].pre_registered_claim = 'baseline';
    delete value_card.claims[0].margin;
    arms_plan.arms = [];
    arms_plan.baseline_only = true;
  }
  const value_card_digest = overrides.tamperStoredCardDigest ?? computeValueCardDigest(value_card);
  const study_lock_digest =
    overrides.tamperStoredLockDigest ??
    computeStudyLockDigest({
      value_card_digest: computeValueCardDigest(value_card),
      metrics,
      claims_matrix,
      environment,
      arms_plan,
    });
  return {
    study_id,
    revision_num,
    status,
    value_card,
    metrics,
    claims_matrix,
    environment,
    arms_plan,
    value_card_digest,
    study_lock_digest,
    purpose_brief: null,
    owner_user: APPROVER,
    study_locked_by: APPROVER,
  };
}

interface CalReceiptFixture {
  pilot?: (string | null)[];
  calibration_id: string;
  suite_digest: string;
  overall_trust_status: string;
  recorded_at?: string;
}

type RouteHandler = (req: Request, res: Response) => unknown;

function installedSuite(tasks = ['tasks/custom/orders']) {
  const suite = 'envs/dev/suites/orders.yaml';
  const text = 'tasks:\n' + tasks.map((task) => `  - path: ${task}\n`).join('');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const manifest = `100644 ${hash(text)} evals/harbor/${suite}\n`;
  return {
    suite,
    text,
    manifest,
    record: {
      environment: TEST_ENV.target,
      status: 'finished',
      release: 'a'.repeat(64),
      inputs_digest: hash(manifest),
    },
  };
}

function createStudyHarness(
  opts: {
    getStudy?: () => SealedFixture | null;
    getStudyRows?: () => SealedFixture[];
    getCalibration?: () => CalReceiptFixture | null;
    getCalibrations?: () => CalReceiptFixture[];
    putStudioClaim?: ActionRoutesDeps['putStudioClaim'];
    readReaderFile?: ActionRoutesDeps['readReaderFile'];
    readSuiteBytes?: ActionRoutesDeps['readSuiteBytes'];
    studyEvidence?: ActionRoutesDeps['studyEvidence'];
    readerAudit?: (digest: string) => string[][];
    metastore?: () => Promise<unknown>;
    launches?: StudioLaunchHistory['launches'];
    knownAnswerSyntheticNames?: true;
    knownAnswerRestrictedSandbox?: true;
    knownAnswerControlledQuery?: true;
    installed?: ReturnType<typeof installedSuite>;
    onStart?: () => void;
    dailySpend?: number[];
    activeRuns?: boolean[];
    loseResponse?: boolean;
    registry?: ApiCall;
    confirmStore?: ActionConfirmStore;
    now?: () => number;
  } = {}
) {
  const routes = new Map<string, RouteHandler>();
  const rawApp: unknown = {
    get: (p: string, h: RouteHandler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: RouteHandler) => routes.set(`POST ${p}`, h),
  };
  const app = rawApp as Application;

  const runNowCalls: Array<Record<string, unknown>> = [];
  const auditInserts: Array<Record<string, string>> = [];
  const studySqlQueries: Array<{ tbl: string; statement: string; params: Record<string, string> }> = [];
  const installed = opts.installed ?? installedSuite();

  const oboRunSql: SqlRunner = vi.fn((statement: string, params: Record<string, string> = {}) => {
    if (statement.includes("action_name = 'approve_reader_access'")) {
      expect(statement).toContain('clicked_by = current_user()');
      expect(params.table).toBe('test_cat.cap_obs.app_actions_v1');
      return Promise.resolve(opts.readerAudit?.(params.digest) ?? []);
    }
    if (/SELECT\s+current_user\(\)/i.test(statement)) return Promise.resolve([[APPROVER]]);
    if (/is_account_group_member/i.test(statement)) return Promise.resolve([['true']]);
    const root = '/Volumes/test_cat/cap_ops/inputs/dev/' + installed.record.inputs_digest + '/';
    if (statement.includes(`read_files('${root}INPUTS'`)) return Promise.resolve([[installed.manifest]]);
    if (statement.includes(`read_files('${root}evals/harbor/${installed.suite}'`))
      return Promise.resolve([[installed.text]]);
    if (/read_files\(/i.test(statement) && /kill-switch\.json/i.test(statement)) {
      return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
    }
    if (/read_files\(/i.test(statement) && /coding-agent-config\.json/i.test(statement)) {
      return Promise.resolve([
        [
          JSON.stringify({
            enabled_agents: [
              {
                agent: 'CODING_AGENT_CLAUDE_CODE',
                config: {
                  models: {
                    model_services: ['test_cat.cap_gateway.coding_default', 'test_cat.cap_gateway.coding_alt'],
                  },
                },
              },
              {
                agent: 'CODING_AGENT_CODEX',
                config: {
                  models: {
                    model_services: [
                      'test_cat.cap_gateway.coding_default',
                      'test_cat.cap_gateway.coding_alt',
                      ASTRA_SERVICE,
                    ],
                  },
                },
              },
            ],
          }),
        ],
      ]);
    }
    if (/read_files\(/i.test(statement) && /prices\.yaml/i.test(statement)) {
      return Promise.resolve([[DEFAULT_PRICES_YAML]]);
    }
    if (/FROM\s+IDENTIFIER\(:tbl\)/i.test(statement) && params.tbl?.endsWith('.study_specs_v1')) {
      studySqlQueries.push({ tbl: params.tbl, statement, params });
      const specs = opts.getStudyRows
        ? opts.getStudyRows().filter((s) => s.study_id === params.study_id)
        : (() => {
            const spec = opts.getStudy ? opts.getStudy() : null;
            return spec && spec.study_id === params.study_id ? [spec] : [];
          })();
      if (specs.length === 0) return Promise.resolve([]);
      return Promise.resolve(
        specs.map((spec) => [
          String(spec.revision_num),
          spec.status,
          JSON.stringify(spec.value_card),
          spec.value_card_digest,
          JSON.stringify(spec.metrics),
          JSON.stringify(spec.claims_matrix),
          JSON.stringify(spec.environment),
          JSON.stringify(spec.arms_plan),
          spec.study_lock_digest,
          JSON.stringify(spec.purpose_brief),
          spec.owner_user,
          spec.study_locked_by,
        ])
      );
    }
    if (/FROM\s+IDENTIFIER\(:tbl\)/i.test(statement) && params.tbl?.endsWith('.study_calibration_v1')) {
      studySqlQueries.push({ tbl: params.tbl, statement, params });
      const cals = opts.getCalibrations
        ? opts.getCalibrations()
        : (() => {
            const cal = opts.getCalibration ? opts.getCalibration() : null;
            return cal ? [cal] : [];
          })();
      if (cals.length === 0) return Promise.resolve([]);
      return Promise.resolve(
        cals.map((cal) => [
          cal.calibration_id,
          cal.suite_digest,
          cal.overall_trust_status,
          cal.recorded_at ?? '2026-12-13T12:00:00Z',
          ...(cal.pilot?.map((value) => value ?? '') ?? []),
        ])
      );
    }
    if (/COALESCE\(SUM\(/i.test(statement)) {
      return Promise.resolve([[String(opts.dailySpend?.shift() ?? 0)]]);
    }
    if (/INSERT INTO/i.test(statement)) {
      auditInserts.push(params);
      if (params.status === 'started') opts.onStart?.();
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  });

  const spApiCall: ApiCall = vi.fn(
    (method: string, apiPath: string, query?: Record<string, string>, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.1/unity-catalog/metastore_summary')
        return opts.metastore?.() ?? Promise.resolve({});
      if (method === 'GET' && opts.registry && apiPath.includes('/software-artifacts/'))
        return opts.registry(method, apiPath, query, body);
      if (method === 'GET' && apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
        return Promise.resolve({ config: { routing: { destinations: [{ name: 'models/claude-sonnet-5-5' }] } } });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
        const name = query?.name ?? '';
        const job_id = name === 'cap-known-answer' ? 9001 : name === 'cap-harbor-codex' ? 4002 : 4001;
        return Promise.resolve({ jobs: [{ job_id, settings: { name } }] });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/get') {
        const jid = Number(query?.job_id ?? 0);
        const name = jid === 9001 ? 'cap-known-answer' : jid === 4002 ? 'cap-harbor-codex' : 'cap-harbor-regression';
        return Promise.resolve({
          job_id: jid,
          settings: { name, run_as: { service_principal_name: EVAL_APP_ID } },
        });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/runs/list') {
        return Promise.resolve({ runs: opts.activeRuns?.shift() ? [{ run_id: 777 }] : [] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as Record<string, unknown>);
        if (opts.loseResponse) throw new Error('Simulated response loss');
        return Promise.resolve({ run_id: 888001 });
      }
      return Promise.reject(new Error(`Unexpected SP API call: ${method} ${apiPath}`));
    }
  );

  const asUser: AsUser = (_req, fn) => fn();
  const confirmStore = opts.confirmStore ?? new ActionConfirmStore({ now: opts.now });

  registerActionRoutes(app, asUser, TEST_ENV, {
    studyEvidence: opts.studyEvidence ?? {
      installed: (matrix) => {
        const expected = matrix.rows.map((r) => 'tasks/custom/' + r.task_slug);
        if (installed.text !== installedSuite(expected).text) throw new Error('different tasks');
        return Promise.resolve({
          inputs: installed.record.inputs_digest,
          release: installed.record.release,
          suiteDigest: CAL_SUITE_DIGEST,
        });
      },
      history: (studyId) => {
        const sealed = opts.getStudy!()!;
        return Promise.resolve({
          studyId,
          revision: sealed.revision_num,
          valueCardDigest: sealed.value_card_digest,
          studyLockDigest: sealed.study_lock_digest,
          knownAnswerSyntheticNames: opts.knownAnswerSyntheticNames,
          knownAnswerRestrictedSandbox: opts.knownAnswerRestrictedSandbox,
          knownAnswerControlledQuery: opts.knownAnswerControlledQuery,
          launches: opts.launches ?? [
            {
              kind: 'known_answer',
              status: 'succeeded',
              runId: '532',
              grader: {
                state: 'eligible',
                tested: 14,
                falsePasses: 0,
                upper: 0.232,
                references: sealed.claims_matrix.rows.length,
                suiteDigest: CAL_SUITE_DIGEST,
              },
            },
          ],
        });
      },
    },
    putStudioClaim: opts.putStudioClaim,
    readReaderFile: opts.readReaderFile,
    readerModelEnabled: () => Promise.resolve(true),
    readSuiteBytes: opts.readSuiteBytes,
    spApiCall,
    oboApiCall: (method, path, query, body) => {
      if (path.includes('metastore_summary')) throw new Error('No user-scoped metastore access');
      if (path.includes('/software-artifacts/')) throw new Error('Registry metadata is unavailable OBO');
      if (
        method === 'GET' &&
        path === '/api/2.0/workspace/export' &&
        query?.path === '/Workspace/kit/.cap-deploy/install.json'
      )
        return Promise.resolve({ content: Buffer.from(JSON.stringify(installed.record)).toString('base64') });
      return spApiCall(method, path, query, body);
    },
    oboRunSql,
    confirmStore,
    actionsEnv: ENABLED_ACTIONS_ENV,
    now: opts.now,
    repoRoot: REPO_ROOT,
  });

  async function callRoute(routeKey: string, body: unknown) {
    const handler = routes.get(routeKey);
    if (!handler) throw new Error(`Route not found: ${routeKey}`);
    let statusCode = 200;
    let jsonBody: Record<string, unknown> = {};
    const headers: Record<string, string> = { 'x-cap-request': '1', 'content-type': 'application/json' };
    const rawReq: unknown = {
      body,
      query: {},
      params: {},
      header: (name: string) => headers[name.toLowerCase()],
      is: (type: string) => (headers['content-type'] ?? '').includes(type),
    };
    const rawRes: unknown = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(data: unknown) {
        jsonBody = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
        return this;
      },
    };
    await handler(rawReq as Request, rawRes as Response);
    return { status: statusCode, body: jsonBody };
  }

  return { callRoute, runNowCalls, auditInserts, studySqlQueries, confirmStore, oboRunSql, spApiCall };
}

describe('Isolated study launches', () => {
  const digest = 'sha256:' + 'f'.repeat(64);
  const artifact = 'test_cat.cap_images.sample-sdk';
  const sdk = { name: 'sdk', runtime_image: artifact + '@' + digest, sdk_package: 'sample-sdk==0.12.0' };
  const tools = {
    name: 'ontology',
    mcp_servers: 'system.ai.genie_one_mcp',
    mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search',
  };
  const domain = 'Orbit Écho 47';
  const domainDigest = createHash('sha256').update('orbit écho 47', 'utf8').digest('hex');
  const controls = buildCalibrationArmsPreset({ knownBad: {} });
  const version = {
    name: 'software-artifacts/' + artifact + '/versions/' + digest,
    digest,
    image_acceleration_details: { status: 'SUCCESS' },
  };
  const getCalibration = () => ({
    calibration_id: 'cal-pass',
    suite_digest: CAL_SUITE_DIGEST,
    overall_trust_status: 'pass',
  });
  const prepare = 'POST /api/cc/actions/prepare';
  const confirm = 'POST /api/cc/actions/confirm';
  function fixture(arm: StudyArmsPlan['arms'][number], job_key: StudyArmsPlan['job_key'] = 'cap_harbor_regression') {
    const model = job_key === 'cap_harbor_codex' ? CODEX_MODEL : DEFAULT_MODEL;
    const study = makeSealedStudy({ explicitComponents: true, current_model: model, job_key });
    study.arms_plan.arms = [arm];
    study.study_lock_digest = computeStudyLockDigest(study);
    const params = {
      job_key,
      model,
      study_id: study.study_id,
      suite: DEFAULT_SUITE,
      attempts: 3,
      n_concurrent: 2,
      arms: [arm],
      shipped_components: 'none' as const,
    };
    const request = (patch: Record<string, unknown> = {}) => ({
      action_name: 'launch_eval_run',
      params: { ...params, ...patch },
    });
    return { study, request };
  }

  function ontologyFixture(ontologyDomain?: string) {
    const { study, request } = fixture(tools);
    if (ontologyDomain !== undefined) {
      study.arms_plan.ontology_domain = ontologyDomain;
      study.study_lock_digest = computeStudyLockDigest(study);
    }
    const check = {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: DEFAULT_SUITE, study_id: study.study_id },
    };
    return {
      study,
      check,
      dryRun: { ...check, params: { ...check.params, dry_run: true } },
      calibration: request({ arms: controls, calibration_mode: true, attempts: 1 }),
      measurement: request(),
    };
  }

  describe.each([
    { label: 'named domain', name: domain, access: domainDigest },
    { label: 'legacy tool discovery', name: undefined, access: 'tools' },
  ])('Ontology with $label', ({ name, access }) => {
    it.each(['check', 'dryRun', 'calibration', 'measurement'] as const)(
      'binds %s to the sealed plan and keeps the display name private',
      async (phase) => {
        const launches = ontologyFixture(name);
        const { study } = launches;
        const knownAnswer = phase === 'check' || phase === 'dryRun';
        const measurement = phase === 'measurement';
        const h = createStudyHarness({
          getStudy: () => study,
          getCalibration: measurement ? getCalibration : undefined,
        });
        const sign = vi.spyOn(h.confirmStore, 'sign');
        const prep = await h.callRoute(prepare, launches[phase]);
        expect(prep.status).toBe(200);
        expect(h.runNowCalls).toHaveLength(0);
        const provenance = {
          study_id: study.study_id,
          study_revision: study.revision_num,
          value_card_digest: study.value_card_digest,
          study_lock_digest: study.study_lock_digest,
          study_run_kind: measurement ? 'measurement' : 'calibration',
          ...(measurement && { study_suite_digest: CAL_SUITE_DIGEST }),
        };
        const [signed] = sign.mock.calls[0];
        expect(signed.study_binding).toStrictEqual({ ...provenance, ontology_access: access });
        expect(prep.body.card).toMatchObject({
          study_binding: signed.study_binding,
          params_summary: signed.params_summary,
        });
        const params = knownAnswer ? signed.validated_known_answer_params : signed.validated_params;
        expect(params).toHaveProperty('study_lock_digest', study.study_lock_digest);
        expect(params).not.toHaveProperty('ontology_access');
        expect(signed.params_summary).not.toMatch(/ontology_access|ontology_domain/);
        expect(signed.params_summary).not.toContain(domainDigest);
        expect(JSON.stringify([signed, prep.body.card]).toLowerCase()).not.toContain(domain.toLowerCase());

        const result = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token });
        expect(result.status).toBe(200);
        const jobParams = knownAnswer
          ? { suite: DEFAULT_SUITE, dry_run: String(phase === 'dryRun') }
          : {
              ...provenance,
              study_revision: String(study.revision_num),
              suite: DEFAULT_SUITE,
              model: DEFAULT_MODEL,
              attempts: measurement ? '3' : '1',
              n_concurrent: '2',
              shipped_components: 'none',
              variant: 'study:explicit-components',
              arms: JSON.stringify(measurement ? [tools] : controls),
            };
        expect(h.runNowCalls).toStrictEqual([
          {
            job_id: knownAnswer ? 9001 : 4001,
            job_parameters: { ...jobParams, ...(phase !== 'dryRun' && { ontology_access: access }) },
          },
        ]);
        expect(h.auditInserts.map((row) => row.params_summary)).toEqual([signed.params_summary, signed.params_summary]);
      }
    );
  });

  it('rejects client-supplied ontology fields before looking up a study', async () => {
    const { check, calibration, measurement } = ontologyFixture(domain);
    const h = createStudyHarness();
    for (const override of [
      { ontology_access: domainDigest },
      { ontology_access: 'tools' },
      { ontology_domain: domain },
    ]) {
      for (const launch of [check, calibration, measurement]) {
        const res = await h.callRoute(prepare, { ...launch, params: { ...launch.params, ...override } });
        expect(res.status).toBe(400);
      }
      const params = { ...measurement.params, arms: [{ ...tools, ...override }] };
      expect((await h.callRoute(prepare, { ...measurement, params })).status).toBe(400);
    }
    expect(h.studySqlQueries).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it.each([
    { ontology_access: 'tools' },
    { ontology_domain: 'Orbit Delta' },
    { study_binding: { ontology_access: 'tools' } },
  ])('rejects an ontology override at confirmation (%j)', async (override) => {
    const { study, measurement } = ontologyFixture(domain);
    const h = createStudyHarness({ getStudy: () => study, getCalibration });
    const prep = await h.callRoute(prepare, measurement);
    expect(prep.status).toBe(200);
    const result = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, ...override });
    expect(result.status).toBe(400);
    expect(h.runNowCalls).toHaveLength(0);
    expect(h.auditInserts).toHaveLength(0);
  });

  it.each([
    { ontology_domain: '' },
    { ontology_domain: ' ' + domain },
    { ontology_domain: 'Ｏrbit Écho 47' },
    { ontology_domain: null },
    { arms: [sdk] },
    { arms: [{ name: 'server', mcp_servers: tools.mcp_servers }] },
    { arms: {} },
  ])('rejects a malformed sealed ontology plan before known-answer review (%j)', async (patch) => {
    const { study, check } = ontologyFixture(domain);
    Object.assign(study.arms_plan, patch);
    study.study_lock_digest = computeStudyLockDigest(study);
    const h = createStudyHarness({ getStudy: () => study });
    const refused = await h.callRoute(prepare, check);
    expect(refused.status).toBe(409);
    expect(refused.body.confirm_token).toBeUndefined();
    expect(h.spApiCall).not.toHaveBeenCalled();
    expect(h.runNowCalls).toHaveLength(0);
  });

  it.each(['cap_harbor_regression', 'cap_harbor_codex'] as const)(
    'binds review, signer and dispatch on %s',
    async (job) => {
      for (const arm of [sdk, tools]) {
        const registry = vi.fn<ApiCall>().mockResolvedValue(version);
        const { study, request } = fixture(arm, job);
        const h = createStudyHarness({ getStudy: () => study, getCalibration, registry });
        const prep = await h.callRoute(prepare, request());
        expect(prep.status).toBe(200);
        expect(prep.body.card).toMatchObject({ arms: [arm] });
        const body = { confirm_token: prep.body.confirm_token, acknowledge_unknown_cost: true };
        expect((await h.callRoute(confirm, body)).status).toBe(200);
        expect((await h.callRoute(confirm, body)).status).toBe(409);
        expect(h.runNowCalls).toHaveLength(1);
        const params = h.runNowCalls[0].job_parameters as Record<string, string>;
        expect(params).toMatchObject({
          study_lock_digest: study.study_lock_digest,
          study_run_kind: 'measurement',
          shipped_components: 'none',
          variant: 'study:explicit-components',
        });
        expect(JSON.parse(params.arms)).toStrictEqual([arm]);
        for (const field of Object.values(arm)) expect(h.auditInserts[0].params_summary).toContain(field);
        expect(registry).toHaveBeenCalledTimes(arm === sdk ? 2 : 0);
        if (arm === sdk)
          expect(registry).toHaveBeenCalledWith('GET', '/api/2.1/unity-catalog/' + version.name, undefined, undefined);
      }
    }
  );

  it('rejects mismatched signed study identity, alternate jobs and confirmation overrides', async () => {
    const { study, request } = fixture(tools);
    const h = createStudyHarness({ getStudy: () => study, getCalibration });
    const prep = await h.callRoute(prepare, request());
    expect(prep.status).toBe(200);
    const confirm_token = prep.body.confirm_token;
    expect((await h.callRoute(confirm, { confirm_token, arms: [sdk] })).status).toBe(400);
    const signed = h.confirmStore.consume(confirm_token, 'approver@example.com');
    if (!signed.ok || !signed.payload.validated_params) throw new Error('Missing signed parameters');
    const payload = signed.payload;
    const params = signed.payload.validated_params;
    for (const patch of [
      { study_binding: undefined },
      { job_key: 'cap_harbor_codex' as const },
      { validated_params: { ...params, study_revision: study.revision_num + 1 } },
      { validated_params: { ...params, arms: [{ ...tools, mcp_tools: 'ontology_search' }] } },
      { validated_params: { ...params, calibration_mode: true } },
      { validated_params: { ...params, command_argv_json: '[]' } },
    ]) {
      const card = h.confirmStore.sign({ ...payload, ...patch });
      expect((await h.callRoute(confirm, { confirm_token: card.confirmToken })).status).toBe(400);
    }
    const wrongJob = h.confirmStore.sign({ ...payload, job_id: '999', target_resource: payload.job_key + ':999' });
    expect((await h.callRoute(confirm, { confirm_token: wrongJob.confirmToken })).status).toBe(409);
    expect(h.runNowCalls).toHaveLength(0);
    expect(h.auditInserts).toHaveLength(0);
  });

  it('checks lock and receipt before registry, rechecks SP metadata before any reservation and refuses drift', async () => {
    const { study, request } = fixture(sdk);
    const registry = vi
      .fn<ApiCall>()
      .mockResolvedValueOnce(version)
      .mockResolvedValue({ ...version, digest: ALT_SUITE_DIGEST });
    let calibrated = false;
    const h = createStudyHarness({
      getStudy: () => study,
      getCalibration: () => (calibrated ? getCalibration() : null),
      registry,
    });
    expect((await h.callRoute(prepare, request())).status).toBe(409);
    calibrated = true;
    for (const arm of [
      { ...sdk, sdk_package: 'sample-sdk==0.12.1' },
      { ...sdk, runtime_image: sdk.runtime_image.replace(/f$/, '0') },
    ])
      expect((await h.callRoute(prepare, request({ arms: [arm] }))).status).toBe(409);
    study.environment = { mode: 'custom_image', image_slug: 'other' };
    study.study_lock_digest = computeStudyLockDigest(study);
    expect((await h.callRoute(prepare, request())).status).toBe(409);
    expect(registry).not.toHaveBeenCalled();
    study.environment = { mode: 'default_ubuntu' };
    study.study_lock_digest = computeStudyLockDigest(study);
    const prep = await h.callRoute(prepare, request());
    expect(prep.status).toBe(200);
    const refused = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/image/);
    expect((await h.callRoute(prepare, request())).status).toBe(409);
    expect(h.auditInserts).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('rejects unbound, mixed, malformed or noncanonical setups before lookup', () => {
    const { request } = fixture(sdk);
    const validate = (patch: Record<string, unknown>) => validatePrepareRequest(request(patch), TEST_ENV.catalog);
    const { params } = validate({});
    expect(computeParamsSha256(params, null)).not.toBe(
      computeParamsSha256({ ...params, arms: [{ ...sdk, sdk_package: 'sample-sdk==1.0' }] }, null)
    );
    expect(() => validatePrepareRequest(request())).toThrow();
    for (const patch of [
      { study_id: undefined },
      { shipped_components: undefined },
      { calibration_mode: true },
      { job_id: 123 },
      { variant: 'other' },
      { runtime_image: sdk.runtime_image },
      { arms: [sdk, tools] },
      { arms: [{ ...sdk, agent: 'command' }] },
      { arms: [{ ...tools, agent: 'codex' }] },
      { arms: [{ ...tools, model: ALT_MODEL }] },
      { arms: [{ ...tools, variant: 'extra' }] },
      { arms: [{ ...tools, skills: '' }] },
      { arms: [{ ...sdk, instructions_file: '' }] },
      { arms: [{ ...sdk, mcp_servers: '' }] },
      { arms: [{ ...sdk, ...tools }] },
      { arms: [{ ...tools, mcp_servers: tools.mcp_servers + ',' }] },
      { arms: [{ ...tools, mcp_tools: tools.mcp_tools.split(',').reverse().join(',') }] },
      { arms: [{ ...tools, mcp_servers: 'test_cat.tools.other' }] },
      { arms: [{ ...sdk, runtime_image: sdk.runtime_image.replace('test_cat', 'other') }] },
      { arms: [{ ...sdk, sdk_package: null }] },
      { arms: [{ ...sdk, runtime_image: undefined }] },
    ])
      expect(() => validate(patch), JSON.stringify(patch)).toThrow();
  });

  it.each(['calibration', 'measurement'] as const)('binds Codex effort to %s review and dispatch', async (phase) => {
    const calibration = phase === 'calibration';
    const { study, request } = fixture(
      calibration ? tools : { name: 'with-mcp', mcp_servers: 'test_cat.tools.sql' },
      'cap_harbor_codex'
    );
    const inheritedDigest = study.study_lock_digest;
    study.arms_plan.reasoning_effort = 'high';
    study.study_lock_digest = computeStudyLockDigest(study);
    expect(study.study_lock_digest).not.toBe(inheritedDigest);
    const h = createStudyHarness({ getStudy: () => study, getCalibration });
    const review = (reasoning_effort?: string) =>
      h.callRoute(
        prepare,
        request({ reasoning_effort, ...(calibration && { arms: controls, calibration_mode: true, attempts: 1 }) })
      );
    for (const effort of [undefined, 'medium']) {
      const refused = await review(effort);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/reasoning_effort/);
    }
    const prep = await review('high');
    expect(prep.status).toBe(200);
    expect((prep.body.card as Record<string, string>).params_summary).toContain('effort=high');
    expect((prep.body.card as Record<string, string>).spend_counting_note).toContain('Codex reasoning effort is high');
    const body = { confirm_token: prep.body.confirm_token, acknowledge_unknown_cost: true };
    expect((await h.callRoute(confirm, { ...body, reasoning_effort: 'medium' })).status).toBe(400);
    expect(h.runNowCalls).toHaveLength(0);
    expect((await h.callRoute(confirm, body)).status).toBe(200);
    expect(h.runNowCalls[0]).toMatchObject({
      job_id: 4002,
      job_parameters: { model: CODEX_MODEL, reasoning_effort: 'high', study_run_kind: phase },
    });
    const next = await review('high');
    delete study.arms_plan.reasoning_effort;
    study.study_lock_digest = computeStudyLockDigest(study);
    const drift = await h.callRoute(confirm, { ...body, confirm_token: next.body.confirm_token });
    expect(drift.status).toBe(409);
    expect(drift.body.code).toBe('STUDY_PLAN_DRIFT');
    expect(h.runNowCalls).toHaveLength(1);
  });

  it('checks the signed effort against review and lock even with inherited components', async () => {
    const job_key = 'cap_harbor_codex';
    const study = makeSealedStudy({ job_key, current_model: CODEX_MODEL, baselineOnly: true });
    study.arms_plan.reasoning_effort = 'high';
    study.study_lock_digest = computeStudyLockDigest(study);
    const h = createStudyHarness({ getStudy: () => study, getCalibration });
    const sign = vi.spyOn(h.confirmStore, 'sign');
    const prep = await h.callRoute(prepare, {
      action_name: 'launch_eval_run',
      params: {
        job_key,
        model: CODEX_MODEL,
        reasoning_effort: 'high',
        attempts: 3,
        n_concurrent: 2,
        arms: [],
        study_id: study.study_id,
        suite: DEFAULT_SUITE,
      },
    });
    expect(prep.status).toBe(200);
    const signed = sign.mock.calls[0][0];
    for (const patch of [
      { study_binding: undefined },
      { validated_params: { ...signed.validated_params!, reasoning_effort: undefined } },
      { params_summary: signed.params_summary.replace('effort=high', 'effort=medium') },
      { params_sha256: 'a'.repeat(64) },
    ]) {
      const changed = h.confirmStore.sign({ ...signed, ...patch });
      const refused = await h.callRoute(confirm, {
        confirm_token: changed.confirmToken,
        acknowledge_unknown_cost: true,
      });
      expect([400, 409]).toContain(refused.status);
    }
    expect(h.runNowCalls).toHaveLength(0);
    expect(h.auditInserts).toHaveLength(0);
    const result = await h.callRoute(confirm, {
      confirm_token: prep.body.confirm_token,
      acknowledge_unknown_cost: true,
    });
    expect(result.status).toBe(200);
    expect(h.runNowCalls[0].job_parameters).toHaveProperty('reasoning_effort', 'high');
    expect(h.runNowCalls[0].job_parameters).not.toHaveProperty('shipped_components');
  });

  it('accepts only locked high effort through isolated Codex Ontology confirmation', async () => {
    const { study, request } = fixture(tools, 'cap_harbor_codex');
    const h = createStudyHarness({ getStudy: () => study, getCalibration });
    const high = request({ reasoning_effort: 'high' });
    expect((await h.callRoute(prepare, high)).status).toBe(409);
    study.arms_plan.reasoning_effort = 'high';
    study.arms_plan.ontology_domain = domain;
    study.study_lock_digest = computeStudyLockDigest(study);
    expect((await h.callRoute(prepare, request())).status).toBe(409);
    expect((await h.callRoute(prepare, request({ reasoning_effort: 'medium' }))).status).toBe(400);
    const sign = vi.spyOn(h.confirmStore, 'sign');
    const prep = await h.callRoute(prepare, high);
    expect(prep.status).toBe(200);
    const signed = sign.mock.calls[0][0];
    expect(signed.validated_params).toMatchObject({ reasoning_effort: 'high', arms: [tools] });
    for (const reasoning_effort of [undefined, 'medium'] as const) {
      const changed = h.confirmStore.sign({
        ...signed,
        validated_params: { ...signed.validated_params!, reasoning_effort },
      });
      const refused = await h.callRoute(confirm, { confirm_token: changed.confirmToken });
      expect([400, 409]).toContain(refused.status);
    }
    expect(h.runNowCalls).toHaveLength(0);
    expect((await h.callRoute(confirm, { confirm_token: prep.body.confirm_token })).status).toBe(200);
    expect(h.runNowCalls[0]).toMatchObject({
      job_id: 4002,
      job_parameters: {
        model: CODEX_MODEL,
        reasoning_effort: 'high',
        ontology_access: domainDigest,
        arms: JSON.stringify([tools]),
      },
    });
  });

  it('keeps the isolated setup out of calibration on the same sealed plan', async () => {
    const { study, request } = fixture(sdk);
    const h = createStudyHarness({ getStudy: () => study });
    const arms = buildCalibrationArmsPreset({ knownBad: {} });
    expect(() => buildCalibrationArmsPreset({ knownBad: tools })).toThrow(/calibration/i);
    expect(() => validateCalibrationArms([arms[0], { ...sdk, name: 'known-bad' }])).toThrow(/calibration/i);
    const prep = await h.callRoute(prepare, request({ arms, calibration_mode: true, attempts: 1 }));
    expect(prep.status).toBe(200);
    expect((await h.callRoute(confirm, { confirm_token: prep.body.confirm_token })).status).toBe(200);
    expect(JSON.parse((h.runNowCalls[0].job_parameters as Record<string, string>).arms)).toStrictEqual(arms);
  });
});

describe('Once-only Studio launches', () => {
  const study = makeSealedStudy();
  const getStudy = () => study;
  const getCalibration = () => ({
    calibration_id: 'cal-pass',
    suite_digest: CAL_SUITE_DIGEST,
    overall_trust_status: 'pass',
  });
  const prepare = 'POST /api/cc/actions/prepare';
  const confirm = 'POST /api/cc/actions/confirm';
  const measurement = {
    action_name: 'launch_eval_run',
    studio_once: true,
    params: {
      study_id: study.study_id,
      job_key: 'cap_harbor_regression',
      suite: DEFAULT_SUITE,
      arms: [{ name: 'cand-a', model: ALT_MODEL }],
      attempts: 3,
      n_concurrent: 2,
      model: DEFAULT_MODEL,
    },
  };
  const check = {
    action_name: 'launch_known_answer',
    studio_once: true,
    params: { job_key: 'cap_known_answer', suite: DEFAULT_SUITE, study_id: study.study_id },
  };
  const calibration = {
    ...measurement,
    params: {
      ...measurement.params,
      calibration_mode: true,
      arms: buildCalibrationArmsPreset({ knownBad: { variant: 'cal:known-bad' } }),
    },
  };
  function storage() {
    const saved = new Map<string, Buffer>();
    const putStudioClaim = vi.fn<NonNullable<ActionRoutesDeps['putStudioClaim']>>((path, content, options) => {
      expect(options).toStrictEqual({ overwrite: false });
      expect(path).toMatch(/^\/Volumes\/test_cat\/cap_evals\/upload_inbox\/_studio_launch-[a-f0-9]{64}\.json$/);
      if (saved.has(path)) throw new Error('Already reserved');
      saved.set(path, content);
      return Promise.resolve();
    });
    return { putStudioClaim, saved };
  }

  function pilotHarness() {
    const installed = installedSuite();
    const sealed = makeSealedStudy({ suite_name: installed.suite, attempts: 2, baselineOnly: true });
    sealed.claims_matrix.measurement_mode = 'pilot';
    sealed.claims_matrix.sealed_suite_digest = CAL_SUITE_DIGEST;
    sealed.study_lock_digest = computeStudyLockDigest(sealed);
    const { putStudioClaim } = storage();
    const receipt = {
      calibration_id: 'pilot-532',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'warn',
      pilot: ['532', '0.232', '1', '0', null, null, null, null],
    };
    const h = createStudyHarness({ getStudy: () => sealed, installed, putStudioClaim, getCalibration: () => receipt });
    const known = { ...check, params: { ...check.params, suite: installed.suite } };
    const run = {
      ...measurement,
      params: {
        ...measurement.params,
        suite: installed.suite,
        arms: [],
        attempts: 2,
        study_suite_digest: CAL_SUITE_DIGEST,
      },
    };
    return { ...h, known, run, sealed, receipt, putStudioClaim };
  }
  it('derives the pilot grader binding from the exact authenticated setup and ignores no human controls', async () => {
    const h = pilotHarness();
    const p = await h.callRoute(prepare, h.known);
    expect(p.status, JSON.stringify(p.body.error)).toBe(200);
    expect(h.runNowCalls).toHaveLength(0);
    const result = await h.callRoute(confirm, { confirm_token: p.body.confirm_token, studio_once: true });
    expect(result.status, JSON.stringify(result.body.error)).toBe(200);
    const job = h.runNowCalls[0].job_parameters as Record<string, string>;
    expect(JSON.parse(job.study_pilot)).toEqual({
      study_id: h.sealed.study_id,
      study_revision: h.sealed.revision_num,
      study_lock_digest: h.sealed.study_lock_digest,
      value_card_digest: h.sealed.value_card_digest,
      study_suite_digest: CAL_SUITE_DIGEST,
    });
    expect(job).not.toHaveProperty('suite_digest');
    expect(h.putStudioClaim).toHaveBeenCalledTimes(1);
  });
  it('measures directly after a real check while refusing repeated or forged control evidence', async () => {
    const h = pilotHarness();
    expect(
      (await h.callRoute(prepare, { ...calibration, params: { ...calibration.params, suite: h.run.params.suite } }))
        .status
    ).not.toBe(200);
    const ok = await h.callRoute(prepare, h.run);
    expect(ok.status, JSON.stringify(ok.body.error)).toBe(200);
    expect(ok.body.card).toMatchObject({ study_binding: { measurement_mode: 'pilot' } });
    expect(h.runNowCalls).toHaveLength(0);
    const result = await h.callRoute(confirm, {
      confirm_token: ok.body.confirm_token,
      studio_once: true,
      acknowledge_unknown_cost: true,
    });
    expect(result.status, JSON.stringify(result.body.error)).toBe(200);
    expect(h.runNowCalls).toHaveLength(1);
    expect(h.runNowCalls[0].job_parameters).toMatchObject({ study_run_kind: 'measurement', attempts: '2' });
  });
  it.each(['run', 'empty', 'missing', 'substitution', 'upper', 'verdict'])(
    'rechecks pilot evidence on confirmation (%s)',
    async (field) => {
      const h = pilotHarness();
      const p = await h.callRoute(prepare, h.run);
      expect(p.status, JSON.stringify(p.body.error)).toBe(200);
      if (field === 'run') {
        h.receipt.pilot[0] = '533';
        h.receipt.calibration_id = 'pilot-533';
      }
      if (field === 'empty') h.receipt.pilot[3] = '1';
      if (field === 'missing') h.receipt.pilot[1] = '';
      if (field === 'substitution') h.receipt.pilot[4] = 'job-42';
      if (field === 'upper') h.receipt.pilot[1] = '0.4';
      if (field === 'verdict') h.receipt.overall_trust_status = 'pass';
      const result = await h.callRoute(confirm, {
        confirm_token: p.body.confirm_token,
        studio_once: true,
        acknowledge_unknown_cost: true,
      });
      expect(result.status).toBe(409);
      expect(h.putStudioClaim).not.toHaveBeenCalled();
      expect(h.runNowCalls).toHaveLength(0);
    }
  );

  describe.each([
    ['known-answer', check],
    ['calibration', calibration],
    ['measurement', measurement],
  ] as const)('Installed suite for %s', (_phase, action) => {
    function setup(onStart?: () => void) {
      const installed = installedSuite(['tasks/custom/first', 'tasks/custom/second']);
      const sealed = makeSealedStudy({ suite_name: installed.suite, caseSlugs: ['first', 'second'] });
      const { putStudioClaim } = storage();
      const h = createStudyHarness({ getStudy: () => sealed, getCalibration, putStudioClaim, installed, onStart });
      const review = () => h.callRoute(prepare, { ...action, params: { ...action.params, suite: installed.suite } });
      return { ...h, review, installed, putStudioClaim };
    }

    it('refuses a changed suite before guided review even when the task count stays constant', async () => {
      const h = setup();
      Object.assign(h.installed, installedSuite(['tasks/custom/first', 'tasks/custom/other']));
      expect(await h.review()).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
      expect(h.auditInserts).toHaveLength(0);
      expect(h.runNowCalls).toHaveLength(0);
    });

    it('signs the same installation and count shown on the card, without adding Job parameters', async () => {
      const h = setup();
      const sign = vi.spyOn(h.confirmStore, 'sign');
      const prep = await h.review();
      expect(prep.status, String(prep.body.error)).toBe(200);
      const binding = {
        installed_release: h.installed.record.release,
        installed_inputs_digest: h.installed.record.inputs_digest,
        task_count: 2,
      };
      expect(prep.body.card).toMatchObject(binding);
      expect(sign.mock.calls[0][0].studio_installation).toStrictEqual(binding);
      if (action.action_name === 'launch_eval_run')
        expect(prep.body.card).toHaveProperty('cost_basis_note', expect.stringContaining('2 own-work tasks'));
      const response = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, studio_once: true });
      expect(response.status, String(response.body.error)).toBe(200);
      expect(h.runNowCalls).toHaveLength(1);
      for (const key of Object.keys(binding)) expect(h.runNowCalls[0].job_parameters).not.toHaveProperty(key);
    });

    it.each(['count', 'same count', 'task files', 'release', 'suite bytes', 'manifest bytes', 'unfinished install'])(
      'refuses changed %s before audit or reservation, even if confirm omits studio_once',
      async (change) => {
        const h = setup();
        const prep = await h.review();
        expect(prep.status).toBe(200);
        if (change === 'count') Object.assign(h.installed, installedSuite());
        if (change === 'same count')
          Object.assign(h.installed, installedSuite(['tasks/custom/first', 'tasks/custom/replacement']));
        if (change === 'task files') {
          // Same path, identical YAML and count. Only the installed task content changed.
          h.installed.manifest += `100644 ${'e'.repeat(64)} evals/harbor/tasks/custom/first/task.toml\n`;
          h.installed.record.inputs_digest = createHash('sha256').update(h.installed.manifest).digest('hex');
        }
        if (change === 'release') h.installed.record.release = 'f'.repeat(64);
        if (change === 'suite bytes') h.installed.text = h.installed.text.replace('second', 'replacement');
        if (change === 'manifest bytes') h.installed.manifest += '\n';
        if (change === 'unfinished install') h.installed.record.status = 'started';
        const result = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token });
        expect(result).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
        expect(h.auditInserts).toHaveLength(0);
        expect(h.putStudioClaim).not.toHaveBeenCalled();
        expect(h.runNowCalls).toHaveLength(0);
      }
    );

    it('records a refusal if the installation changes during the final spend checks', async () => {
      const h = setup(() => {
        h.installed.record.release = 'e'.repeat(64);
      });
      const prep = await h.review();
      const result = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, studio_once: true });
      expect(result).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
      expect(h.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
      expect(h.auditInserts[1].error_code).toBe('STUDY_PLAN_DRIFT');
      expect(h.putStudioClaim).not.toHaveBeenCalled();
      expect(h.runNowCalls).toHaveLength(0);
    });

    it('blocks a change during the create-only claim without releasing the reservation', async () => {
      const h = setup();
      const prep = await h.review();
      h.putStudioClaim.mockImplementationOnce(() => {
        Object.assign(h.installed, installedSuite(['tasks/custom/first', 'tasks/custom/replacement']));
        return Promise.resolve();
      });
      const result = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, studio_once: true });
      expect(result).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
      expect(h.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
      expect(h.putStudioClaim).toHaveBeenCalledTimes(1);
      expect(h.runNowCalls).toHaveLength(0);
    });

    it('rejects client overrides and missing, malformed or inconsistent signed installation fields', async () => {
      const h = setup();
      const sign = vi.spyOn(h.confirmStore, 'sign');
      const prep = await h.review();
      const signed = sign.mock.calls[0][0];
      const pin = signed.studio_installation!;
      for (const key of Object.keys(pin)) {
        const res = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, [key]: 'override' });
        expect(res.status).toBe(400);
      }
      for (const changed of [
        undefined,
        { ...pin, installed_inputs_digest: 'x' },
        { ...pin, installed_release: '' },
        { ...pin, task_count: 0 },
      ]) {
        const invalid = h.confirmStore.sign({ ...signed, studio_installation: changed });
        expect((await h.callRoute(confirm, { confirm_token: invalid.confirmToken })).status).toBe(400);
      }
      const drift = h.confirmStore.sign({ ...signed, studio_installation: { ...pin, task_count: 3 } });
      expect((await h.callRoute(confirm, { confirm_token: drift.confirmToken })).status).toBe(409);
      expect(h.auditInserts).toHaveLength(0);
      expect(h.putStudioClaim).not.toHaveBeenCalled();
      expect(h.runNowCalls).toHaveLength(0);
    });
  });

  it('requires the installed task digest on the latest successful check at review and confirmation', async () => {
    const installed = installedSuite();
    const sealed = makeSealedStudy({ suite_name: installed.suite });
    const studyId = sealed.study_id;
    const request = { ...calibration, params: { ...calibration.params, suite: installed.suite } };
    let observed = ALT_SUITE_DIGEST;
    let current = CAL_SUITE_DIGEST;
    const evidence: NonNullable<ActionRoutesDeps['studyEvidence']> = {
      installed: () =>
        Promise.resolve({
          inputs: installed.record.inputs_digest,
          release: installed.record.release,
          suiteDigest: current,
        }),
      history: () =>
        Promise.resolve({
          studyId,
          revision: sealed.revision_num,
          valueCardDigest: sealed.value_card_digest,
          studyLockDigest: sealed.study_lock_digest,
          launches: [
            {
              kind: 'known_answer',
              runId: '51',
              status: 'succeeded',
              grader: {
                state: 'eligible',
                tested: 14,
                falsePasses: 0,
                upper: 0.23,
                references: 1,
                suiteDigest: observed,
              },
            },
          ],
        }),
    };
    const h = createStudyHarness({ getStudy: () => sealed, installed, getCalibration, studyEvidence: evidence });
    const blocked = { status: 409, body: { code: 'STUDY_PLAN_DRIFT' } };
    expect(await h.callRoute(prepare, request)).toMatchObject(blocked);
    observed = CAL_SUITE_DIGEST;
    const prep = await h.callRoute(prepare, request);
    expect(prep.status).toBe(200);
    observed = ALT_SUITE_DIGEST;
    expect(await h.callRoute(confirm, { confirm_token: prep.body.confirm_token })).toMatchObject(blocked);
    // The new tasks have valid proofs, but neither the original calibration
    // receipt nor the newer check can override a sealed task digest.
    current = ALT_SUITE_DIGEST;
    expect(
      await h.callRoute(prepare, { ...measurement, params: { ...measurement.params, suite: installed.suite } })
    ).toMatchObject(blocked);
    sealed.claims_matrix.sealed_suite_digest = CAL_SUITE_DIGEST;
    sealed.study_lock_digest = computeStudyLockDigest(sealed);
    expect(await h.callRoute(prepare, request)).toMatchObject(blocked);
    expect(await h.callRoute(prepare, { ...check, params: { ...check.params, suite: installed.suite } })).toMatchObject(
      blocked
    );
    expect(h.auditInserts).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it.each([
    { environment: 'other' },
    { status: 'started' },
    { admin_code_at: null },
    { inputs_digest: '' },
    { release: 'not-an-anchor' },
  ])('requires a completed installation for guided reviews (%j)', async (patch) => {
    const installed = installedSuite();
    Object.assign(installed.record, patch);
    const h = createStudyHarness({ getStudy, getCalibration, installed });
    for (const request of [check, calibration, measurement]) {
      const res = await h.callRoute(prepare, request);
      expect(res).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
      expect(res.body.confirm_token).toBeUndefined();
    }
    const manual = await h.callRoute(prepare, { action_name: check.action_name, params: check.params });
    expect(manual.status).toBe(200);
    expect(manual.body.card).not.toHaveProperty('installed_inputs_digest');
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('refuses a changed install while preparing a card, even for a release suite without a model cost', async () => {
    const installed = installedSuite();
    const h = createStudyHarness({ getStudy, installed });
    const run = vi.mocked(h.oboRunSql).getMockImplementation()!;
    vi.mocked(h.oboRunSql).mockImplementation((statement, params) => {
      if (statement.includes('COALESCE(SUM(')) installed.record.inputs_digest = 'e'.repeat(64);
      return run(statement, params);
    });
    const response = await h.callRoute(prepare, check);
    expect(response.status).toBe(409);
    expect(response.body.confirm_token).toBeUndefined();
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('rechecks shipped suite bytes against the release table, even with the same install record', async () => {
    let bytes = readFileSync(path.join(REPO_ROOT, 'evals/harbor', DEFAULT_SUITE));
    const h = createStudyHarness({ getStudy, getCalibration, readSuiteBytes: () => bytes });
    const prep = await h.callRoute(prepare, measurement);
    expect(prep.body.card).toMatchObject({ task_count: 1 });
    bytes = Buffer.concat([bytes, Buffer.from('# changed')]);
    const response = await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, studio_once: true });
    expect(response).toMatchObject({ status: 409, body: { code: 'STUDY_PLAN_DRIFT' } });
    expect(h.auditInserts).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('requires verified suite bytes before issuing a guided card and preserves unknown-cost consent', async () => {
    const installed = installedSuite();
    const sealed = makeSealedStudy({ suite_name: installed.suite });
    const h = createStudyHarness({ getStudy: () => sealed, getCalibration, installed });
    const run = vi.mocked(h.oboRunSql).getMockImplementation()!;
    vi.mocked(h.oboRunSql).mockImplementation((statement, params) =>
      statement.includes('prices.yaml') ? Promise.resolve([]) : run(statement, params)
    );
    const request = { ...measurement, params: { ...measurement.params, suite: installed.suite } };
    installed.text += '  - path: tasks/custom/unreviewed\n';
    const refused = await h.callRoute(prepare, request);
    expect(refused.status).toBe(409);
    expect(refused.body.confirm_token).toBeUndefined();
    Object.assign(installed, installedSuite());
    const prep = await h.callRoute(prepare, request);
    expect(prep.body.card).toMatchObject({ task_count: 1, estimated_cost_usd: null, requires_unknown_cost_ack: true });
    expect((await h.callRoute(confirm, { confirm_token: prep.body.confirm_token, studio_once: true })).status).toBe(
      400
    );
    expect(h.auditInserts).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  describe('Controlled data comparisons', () => {
    const suite = 'envs/dev/suites/orders.yaml';
    const root = '/Volumes/test_cat/cap_ops/inputs/_studio_readers/dev';
    const applicationId = '44444444-5555-6666-7777-888888888888';
    const groupId = '98765432101234567';
    const phases = ['check', 'calibration', 'measurement'] as const;

    function readerStudy(harness: 'codex' | 'claude-code' = 'codex', profileChanges: Record<string, unknown> = {}) {
      const codex = harness === 'codex';
      const model = codex ? 'openai/' + ASTRA_SERVICE : DEFAULT_MODEL;
      const job_key = codex ? 'cap_harbor_codex' : 'cap_harbor_regression';
      const sealed = makeSealedStudy({
        suite_name: suite,
        job_key,
        current_model: model,
        n_concurrent: 2,
        explicitComponents: true,
      });
      sealed.purpose_brief = {
        summary: 'Compare answers from current and modeled orders.',
        execution: { kind: 'data', verification: 'live_workspace', harness },
        pillars: [],
        citations: [],
        out_of_scope: [],
      };
      const profile = {
        version: 1,
        study_id: sealed.study_id,
        workspace_id: TEST_ENV.workspaceId,
        warehouse_id: TEST_ENV.warehouse,
        suite,
        model,
        expires_at: Math.floor(Date.now() / 1000) + 3660,
        minutes: 60,
        readers: [
          { label: 'Current', application_id: applicationId, tables: ['original.sales.orders'], domain: 'tools' },
          { label: 'Modeled', temporary_group_id: groupId, tables: ['modeled.sales.orders'], domain: 'a'.repeat(64) },
        ],
        protected: ['grading.private.answers'],
        ...profileChanges,
      };
      const bytes = Buffer.from(
        profileChanges.controlled_query ? canonicalJsonStringify(profile) : JSON.stringify(profile) + '\n'
      );
      const pair = createHash('sha256').update(bytes).digest('hex');
      const arm = {
        name: 'modeled-data',
        mcp_servers: STUDIO_MCP_SERVER,
        mcp_tools: STUDIO_MCP_TOOLS,
        reader_pair: pair,
      };
      sealed.arms_plan.arms = [arm];
      if (codex) sealed.arms_plan.reasoning_effort = 'high';
      const grading = !!profileChanges.grading;
      if (grading) {
        sealed.claims_matrix = protectedMatrix(suite, 'claim-1');
        sealed.value_card.planned_attempts = sealed.arms_plan.attempts = 2;
        sealed.value_card_digest = computeValueCardDigest(sealed.value_card);
      }
      sealed.study_lock_digest = computeStudyLockDigest(sealed);
      const allowSyntheticNames = profileChanges.allow_synthetic_names === true ? (true as const) : undefined;
      const restrictedSandbox = profileChanges.restricted_sandbox === true ? (true as const) : undefined;
      const controlledQuery = profileChanges.controlled_query === true ? (true as const) : undefined;
      const approval = readerApproval(TEST_ENV, sealed, pair, allowSyntheticNames, restrictedSandbox, controlledQuery);
      const profilePath = root + '/profiles/' + sealed.study_id + '.json';
      const statusPath = root + '/status/' + sealed.study_lock_digest + '-' + pair + '.json';
      const files = new Map([
        [profilePath, bytes],
        [approval.path, approval.body],
      ]);
      const readReaderFile = vi.fn<NonNullable<ActionRoutesDeps['readReaderFile']>>((path, limit) => {
        const file = files.get(path);
        if (!file)
          return Promise.reject(new VolumeReadError('missing_file', 404, 'Missing fixture', 'Check the profile.'));
        if (file.length > limit) throw new Error('Reader file exceeds the requested limit.');
        return Promise.resolve(file);
      });
      const store = storage();
      const installed = installedSuite(sealed.claims_matrix.rows.map((r) => 'tasks/custom/' + r.task_slug));
      const launches: StudioLaunchHistory['launches'] = [];
      const approved = [
        [
          APPROVER,
          'verify access before launch and one measurement' +
            (controlledQuery ? ' restricted_sandbox=true controlled_query=true' : ''),
        ],
      ];
      const metastore = vi.fn<() => Promise<unknown>>().mockResolvedValue({});
      const broker = (
        knownAnswerSyntheticNames = allowSyntheticNames,
        knownAnswerRestrictedSandbox = restrictedSandbox,
        knownControlled = !!controlledQuery
      ) =>
        createStudyHarness({
          getStudy: () => sealed,
          metastore,
          installed,
          ...(grading && {
            launches,
            knownAnswerSyntheticNames,
            knownAnswerRestrictedSandbox,
            knownAnswerControlledQuery: knownControlled || undefined,
            readerAudit: (digest: string) =>
              digest === createHash('sha256').update(approval.body).digest('hex') ? approved : [],
          }),
          getCalibration: grading
            ? () => ({
                calibration_id: 'pilot-532',
                suite_digest: CAL_SUITE_DIGEST,
                overall_trust_status: 'warn',
                pilot: ['532', '0.232', '1', '0', null, null, null, null],
              })
            : getCalibration,
          putStudioClaim: store.putStudioClaim,
          readReaderFile,
          readSuiteBytes: (path) => (path === 'evals/harbor/' + suite ? installed.text : null),
        });
      const binding = {
        study_id: sealed.study_id,
        study_revision: sealed.revision_num,
        value_card_digest: sealed.value_card_digest,
        study_lock_digest: sealed.study_lock_digest,
      };
      const common = {
        ...binding,
        job_key,
        suite,
        model,
        attempts: sealed.arms_plan.attempts,
        n_concurrent: 2,
        shipped_components: 'none',
        ...(codex && { reasoning_effort: 'high' }),
      };
      const requests = {
        check: { ...check, params: { ...binding, job_key: 'cap_known_answer', suite } },
        calibration: {
          ...calibration,
          params: { ...common, arms: calibration.params.arms, calibration_mode: true, study_run_kind: 'calibration' },
        },
        measurement: {
          ...measurement,
          params: { ...common, arms: [arm], study_run_kind: 'measurement', study_suite_digest: CAL_SUITE_DIGEST },
        },
      };
      return {
        ...store,
        launches,
        metastore,
        approved,
        broker,
        requests,
        sealed,
        binding,
        arm,
        pair,
        files,
        profilePath,
        approval,
        statusPath,
        readReaderFile,
      };
    }

    type ReaderFixture = ReturnType<typeof readerStudy>;
    type ReaderHarness = ReturnType<typeof createStudyHarness>;

    function protectedStudy(
      synthetic: boolean | 'restricted' | 'controlled' = false,
      harness: 'codex' | 'claude-code' = 'codex'
    ) {
      const restricted = synthetic === 'restricted' || synthetic === 'controlled';
      const controlled = synthetic === 'controlled';
      const f = readerStudy(harness, {
        grading: { table_id: applicationId },
        ...(synthetic && {
          ...(restricted ? { restricted_sandbox: true } : { allow_synthetic_names: true }),
          ...(controlled && { controlled_query: true }),
          readers: [
            { label: 'Current', application_id: applicationId, tables: ['original.sales.orders'], domain: 'tools' },
            {
              label: 'Modeled',
              application_id: '33333333-5555-6666-7777-888888888888',
              tables: ['modeled.sales.orders'],
              domain: 'tools',
            },
          ],
        }),
      });
      const path = f.statusPath.replace('/status/', '/status/check-');
      const status = (change: Record<string, unknown> = {}) =>
        f.files.set(
          path,
          Buffer.from(
            JSON.stringify({
              version: 1,
              pair: f.pair,
              lock: f.binding.study_lock_digest,
              revision: f.binding.study_revision,
              run: '532',
              state: 'released',
              seconds: 12,
              ...(restricted
                ? { restrictedSandbox: true, visibility: 'hidden' }
                : synthetic && { allowSyntheticNames: true, visibility: 'names_only' }),
              ...(controlled && { controlledQuery: true }),
              ...change,
            })
          )
        );
      return { ...f, path, status };
    }

    const sandboxPolicies = [
      ['codex', 'restricted'],
      ['claude-code', 'restricted'],
      ['codex', 'controlled'],
    ] as const;
    it.each(sandboxPolicies)(
      'signs both %s launches and verifies the %s Sandbox policy against the current profile at confirmation',
      async (harness, policy) => {
        const controlled = policy === 'controlled';
        const f = protectedStudy(policy, harness);
        f.metastore.mockResolvedValue({ owner: harness === 'codex' ? 'account users' : 'narrow group' });
        const h = f.broker();
        const sign = vi.spyOn(h.confirmStore, 'sign');
        const submit = (confirm_token: unknown) =>
          h.callRoute(confirm, { confirm_token, acknowledge_unknown_cost: true });
        for (const phase of ['check', 'measurement'] as const) {
          const request = f.requests[phase];
          const prepareReview = () => h.callRoute(prepare, request);
          if (phase === 'measurement') {
            f.launches.push({
              kind: 'known_answer',
              runId: '532',
              status: 'succeeded',
              grader: {
                state: 'eligible',
                tested: 14,
                references: 7,
                falsePasses: 0,
                upper: 0.232,
                suiteDigest: CAL_SUITE_DIGEST,
              },
            });
            for (const change of [
              { controlledQuery: controlled ? undefined : true },
              { controlledQuery: false },
              { restrictedSandbox: undefined, visibility: undefined },
              { restrictedSandbox: false },
              { allowSyntheticNames: true },
              { visibility: undefined },
              { visibility: 'names_only' },
              { state: 'blocked', issue: 'sandbox_scope' },
              { issue: 'definition' },
              { run: '533' },
            ]) {
              f.status(change);
              expect((await prepareReview()).status).toBe(409);
            }
            f.status();
            expect((await f.broker(true).callRoute(prepare, request)).status).toBe(409);
            expect((await f.broker(undefined, true, !controlled).callRoute(prepare, request)).status).toBe(409);
          }
          for (const key of [
            'restrictedSandbox',
            'restricted_sandbox',
            'controlledQuery',
            'controlled_query',
            'broadMetastoreOwner',
          ]) {
            expect(
              (await h.callRoute(prepare, { ...request, params: { ...request.params, [key]: true } })).status
            ).toBe(400);
          }
          const prepared = await prepareReview();
          expect(prepared.status).toBe(200);
          const card = prepared.body.card as { trial_only_model_notes: string[] };
          const notice = controlled ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE;
          expect(card.trial_only_model_notes.slice(-1)).toEqual([notice]);
          expect(JSON.stringify(card).split(notice)).toHaveLength(2);
          expect(JSON.stringify(card)).not.toContain(controlled ? RESTRICTED_SANDBOX_NOTICE : CONTROLLED_QUERY_NOTICE);
          const [payload] = sign.mock.calls[sign.mock.calls.length - 1];
          const v4 = ' restricted_sandbox=true';
          const v5 = v4 + ' controlled_query=true';
          const marker = controlled ? v5 : v4;
          expect(payload.params_summary.split(marker)).toHaveLength(2);
          expect(payload.params_summary).not.toContain('synthetic_names=');
          expect(payload.params_summary.includes('controlled_query=')).toBe(controlled);
          // Even a consistent summary and hash from a different app version
          // cannot change the policy in the approved profile.
          if (harness === 'codex') {
            const staleQuery = controlled ? undefined : true;
            const stale = h.confirmStore.sign({
              ...payload,
              params_summary: payload.params_summary.replace(marker, controlled ? v4 : v5),
              params_sha256: payload.validated_known_answer_params
                ? computeKnownAnswerParamsSha256(payload.validated_known_answer_params, {
                    pair: f.pair,
                    restrictedSandbox: true,
                    controlledQuery: staleQuery,
                  })
                : computeParamsSha256(
                    payload.validated_params!,
                    payload.estimated_cost_usd,
                    undefined,
                    true,
                    staleQuery
                  ),
            });
            expect((await submit(stale.confirmToken)).status).toBe(409);
          }
          for (const replacement of [
            '',
            marker + marker,
            ' synthetic_names=true',
            marker + ' synthetic_names=true',
            controlled ? v4 : v5,
            ' controlled_query=true',
            v4 + ' controlled_query=false',
            v5 + ' controlled_query=true',
          ]) {
            const altered = h.confirmStore.sign({
              ...payload,
              params_summary: payload.params_summary.replace(marker, replacement),
            });
            expect((await submit(altered.confirmToken)).status).toBe(409);
          }
          if (phase === 'measurement') {
            f.status(controlled ? { controlledQuery: undefined } : { visibility: 'names_only' });
            expect((await submit(prepared.body.confirm_token)).status).toBe(409);
            f.status();
          } else {
            const old = readerApproval(TEST_ENV, f.sealed, f.pair, undefined, controlled || undefined);
            f.files.set(old.path, old.body);
            f.files.delete(f.approval.path);
            expect((await prepareReview()).status).toBe(409);
            expect((await submit(prepared.body.confirm_token)).status).toBe(409);
            f.files.set(f.approval.path, f.approval.body);
          }
          if (harness === 'codex') {
            const [owner, summary] = f.approved[0];
            f.approved[0] = [owner, controlled ? summary.replace(' controlled_query=true', '') : summary + v5];
            expect((await prepareReview()).status).toBe(409);
            f.approved[0] = [owner, summary];
          }
          const token = (await prepareReview()).body.confirm_token;
          expect((await submit(token)).status).toBe(200);
          expect((await submit(token)).status).toBe(409);
        }
        expect(h.runNowCalls).toHaveLength(2);
        expect(f.saved.size).toBe(2);
        expect(JSON.stringify(h.runNowCalls)).not.toMatch(/restricted|controlled|visibility|synthetic|metastore/i);
        expect(h.auditInserts.map((i) => i.status)).toEqual(['started', 'succeeded', 'started', 'succeeded']);
        for (const row of h.auditInserts)
          expect(row.params_summary).toContain(
            controlled ? 'restricted_sandbox=true controlled_query=true' : 'restricted_sandbox=true'
          );
      }
    );

    it.each(['codex', 'claude-code'] as const)(
      'binds both %s launches to the explicit synthetic names decision',
      async (harness) => {
        const f = protectedStudy(true, harness);
        const h = f.broker();
        const sign = vi.spyOn(h.confirmStore, 'sign');
        const submit = (confirm_token: unknown) =>
          h.callRoute(confirm, { confirm_token, acknowledge_unknown_cost: true });
        for (const phase of ['check', 'measurement'] as const) {
          const request = f.requests[phase];
          const review = () => h.callRoute(prepare, request);
          if (phase === 'measurement') {
            f.launches.push({
              kind: 'known_answer',
              runId: '532',
              status: 'succeeded',
              grader: {
                state: 'eligible',
                tested: 14,
                references: 7,
                falsePasses: 0,
                upper: 0.232,
                suiteDigest: CAL_SUITE_DIGEST,
              },
            });
            for (const invalid of [
              { allowSyntheticNames: undefined },
              { allowSyntheticNames: undefined, visibility: undefined },
              { visibility: undefined },
              { visibility: 'definition' },
              { issue: 'metadata' },
              { run: '533' },
            ]) {
              f.status(invalid);
              expect((await review()).status).toBe(409);
            }
            f.status();
          }
          const prep = await review();
          expect(prep.status).toBe(200);
          expect(prep.body.card).toMatchObject({
            trial_only_model_notes: expect.arrayContaining([
              expect.stringMatching(/synthetic data.*known object names.*definitions.*answer key/),
            ]) as string[],
          });
          const [payload] = sign.mock.calls[sign.mock.calls.length - 1];
          expect(payload.params_summary.split(' ').filter((part) => part.startsWith('synthetic_names='))).toEqual([
            'synthetic_names=true',
          ]);
          const stripped = h.confirmStore.sign({
            ...payload,
            params_summary: payload.params_summary.replace(' synthetic_names=true', ''),
          });
          expect((await submit(stripped.confirmToken)).status).toBe(409);
          if (phase === 'measurement') {
            f.status({ allowSyntheticNames: undefined, visibility: undefined });
            expect((await submit(prep.body.confirm_token)).status).toBe(409);
            f.status({ visibility: 'hidden' });
          } else {
            const old = readerApproval(TEST_ENV, f.sealed, f.pair);
            f.files.set(old.path, old.body);
            f.files.delete(f.approval.path);
            expect((await review()).status).toBe(409);
            expect((await submit(prep.body.confirm_token)).status).toBe(409);
            f.files.set(f.approval.path, f.approval.body);
          }
          expect((await submit((await review()).body.confirm_token)).status).toBe(200);
          expect(JSON.stringify(h.runNowCalls[h.runNowCalls.length - 1].job_parameters)).not.toMatch(
            /synthetic|visibility/i
          );
        }
        expect(f.saved.size).toBe(2);
        expect(h.runNowCalls).toHaveLength(2);
        expect(h.auditInserts.map((item) => item.status)).toEqual(['started', 'succeeded', 'started', 'succeeded']);
        for (const item of h.auditInserts) expect(item.params_summary).toContain('synthetic_names=true');
      }
    );

    it('refuses temporary readers, a different previous check policy or a client-supplied exception', async () => {
      const mixed = readerStudy('codex', { grading: { table_id: applicationId }, allow_synthetic_names: true });
      expect((await mixed.broker().callRoute(prepare, mixed.requests.check)).status).toBe(409);
      const f = protectedStudy();
      const h = f.broker(true);
      for (const field of ['allowSyntheticNames', 'allow_synthetic_names', 'synthetic_names']) {
        const request = f.requests.check;
        expect((await h.callRoute(prepare, { ...request, params: { ...request.params, [field]: true } })).status).toBe(
          400
        );
      }
      f.launches.push({ kind: 'known_answer', runId: '532', status: 'failed' });
      f.status({ state: 'blocked', issue: 'definition' });
      expect((await h.callRoute(prepare, f.requests.check)).status).toBe(409);
      expect(h.runNowCalls).toHaveLength(0);
    });

    it.each(['restricted', 'controlled'] as const)(
      'requires a diagnosed, cleaned failure or release before a %s retry',
      async (policy) => {
        const f = protectedStudy(policy);
        const h = f.broker();
        f.launches.push({ kind: 'known_answer', runId: '532', status: 'failed' });
        const retry = () => h.callRoute(prepare, f.requests.check);
        f.status({ state: 'blocked', visibility: undefined });
        expect((await retry()).status).toBe(409);
        f.status({ state: 'blocked', issue: 'sandbox_scope', visibility: undefined });
        expect(
          (await f.broker(undefined, true, policy !== 'controlled').callRoute(prepare, f.requests.check)).status
        ).toBe(409);
        const review = await retry();
        expect(review.status).toBe(200);
        expect(review.body.card).toHaveProperty('params_summary', expect.stringContaining('restricted_sandbox=true'));
        f.status({ state: 'cleaning', visibility: undefined });
        expect((await h.callRoute(confirm, { confirm_token: review.body.confirm_token })).status).toBe(409);
        expect(h.runNowCalls).toHaveLength(0);
      }
    );

    it('discloses the protected check, keeps the Job parameters closed and reserves exactly one retry per cleaned failure', async () => {
      const f = protectedStudy();
      const h = f.broker();
      const review = () => h.callRoute(prepare, f.requests.check);
      const launch = (p: Awaited<ReturnType<typeof review>>) =>
        h.callRoute(confirm, { confirm_token: p.body.confirm_token });
      const first = await review();
      expect(first.status).toBe(200);
      expect(first.body.card).toMatchObject({
        cost_basis_note: expect.stringMatching(/both readers and the protected grader/) as string,
        trial_only_model_notes: [expect.stringMatching(/removes the added access/)],
        params_summary: expect.stringContaining('isolated_readers=' + f.pair + ' verify_before_launch=true') as string,
      });
      const stale = await review();
      expect((await launch(first)).status).toBe(200);
      const b = f.binding;
      expect(h.runNowCalls[0].job_parameters).toEqual({
        suite,
        dry_run: 'false',
        study_pilot: pilotJobParameter(
          b.study_id,
          b.study_revision,
          b.value_card_digest,
          b.study_lock_digest,
          CAL_SUITE_DIGEST
        ),
      });
      f.launches.push({ kind: 'known_answer', runId: '532', status: 'failed' });
      expect((await review()).status).toBe(409);
      for (const patch of [
        { state: 'cleaning' },
        { state: 'attention' },
        { state: 'blocked', issue: 'cleanup' },
        { run: '531' },
      ]) {
        f.status(patch);
        expect((await review()).status).toBe(409);
      }
      f.status({ state: 'blocked', issue: 'membership', side: 'modeled-data' });
      expect((await launch(stale)).status).toBe(409);
      const retry = await review();
      const duplicate = await review();
      expect((await launch(retry)).status).toBe(200);
      expect((await launch(duplicate)).status).toBe(503);
      expect(f.saved.size).toBe(2);
      expect(h.runNowCalls).toHaveLength(2);
      expect(h.runNowCalls[1].idempotency_token).not.toEqual(h.runNowCalls[0].idempotency_token);
      expect(h.runNowCalls[1].job_parameters).toEqual(h.runNowCalls[0].job_parameters);
    });

    it('requires the exact protected owner grant and refuses a signed confirmation without disclosure', async () => {
      const f = protectedStudy();
      const h = f.broker();
      const sign = vi.spyOn(h.confirmStore, 'sign');
      const prep = await h.callRoute(prepare, f.requests.check);
      expect(prep.status).toBe(200);
      const [payload] = sign.mock.calls[0];
      const altered = h.confirmStore.sign({
        ...payload,
        params_summary: payload.params_summary.replace(' verify_before_launch=true', ''),
      });
      expect((await h.callRoute(confirm, { confirm_token: altered.confirmToken })).status).toBe(409);
      f.approved.length = 0;
      expect((await h.callRoute(prepare, f.requests.check)).status).toBe(409);
      expect((await h.callRoute(confirm, { confirm_token: prep.body.confirm_token })).status).toBe(409);
      expect(h.runNowCalls).toHaveLength(0);
      expect(f.saved.size).toBe(0);
    });

    it('requires both the passing receipt and the same released controller run at prepare and confirm', async () => {
      const f = protectedStudy();
      const h = f.broker();
      const measure = () => h.callRoute(prepare, f.requests.measurement);
      f.launches.push({
        kind: 'known_answer',
        runId: '532',
        status: 'succeeded',
        grader: {
          state: 'eligible',
          tested: 14,
          references: 7,
          falsePasses: 0,
          upper: 0.232,
          suiteDigest: CAL_SUITE_DIGEST,
        },
      });
      expect((await measure()).status).toBe(409);
      for (const patch of [
        { run: '531' },
        { state: 'blocked' },
        { state: 'checking' },
        { issue: 'credential' },
        { side: 'current' },
        { seconds: 14401 },
        { lock: ALT_SUITE_DIGEST },
        { revision: 1 },
        { pair: ALT_SUITE_DIGEST },
        { handoff: '123' },
      ]) {
        f.status(patch);
        expect((await measure()).status).toBe(409);
      }
      f.status();
      expect((await h.callRoute(prepare, f.requests.check)).status).toBe(409);
      const prep = await measure();
      expect(prep.status).toBe(200);
      const submit = (token: unknown) => h.callRoute(confirm, { confirm_token: token, acknowledge_unknown_cost: true });
      f.status({ run: '533' });
      expect((await submit(prep.body.confirm_token)).status).toBe(409);
      expect(h.runNowCalls).toHaveLength(0);
      f.status();
      expect((await submit((await measure()).body.confirm_token)).status).toBe(200);
      expect(h.runNowCalls).toHaveLength(1);
    });

    function expectNoLaunch(f: ReaderFixture, h: ReaderHarness) {
      expect(h.oboRunSql).not.toHaveBeenCalledWith(expect.stringMatching(/COALESCE\(SUM\(/i), expect.anything());
      expect(h.auditInserts).toHaveLength(0);
      expect(f.putStudioClaim).not.toHaveBeenCalled();
      for (const call of vi.mocked(h.spApiCall).mock.calls)
        expect(call).toEqual(['GET', '/api/2.1/unity-catalog/metastore_summary']);
      expect(h.runNowCalls).toHaveLength(0);
    }

    it.each(['check', 'calibration', 'measurement', 'synthetic'] as const)(
      'blocks a sealed %s on a confirmed metastore finding at prepare and confirm',
      async (phase) => {
        const f = phase === 'synthetic' ? protectedStudy(true) : readerStudy();
        const h = f.broker();
        const request = f.requests[phase === 'synthetic' ? 'check' : phase];
        f.metastore.mockRejectedValueOnce(new Error('private failure'));
        const ready = await h.callRoute(prepare, request);
        expect(ready.status).toBe(200);
        expect(JSON.stringify(ready.body)).not.toContain('private failure');
        vi.mocked(h.oboRunSql).mockClear();
        vi.mocked(h.spApiCall).mockClear();
        f.metastore.mockResolvedValue({ owner: ' account USERS ', id: 'private identifier' });
        const blocked = await h.callRoute(prepare, request);
        const drift = await h.callRoute(confirm, {
          confirm_token: ready.body.confirm_token,
          acknowledge_unknown_cost: true,
        });
        for (const result of [blocked, drift]) {
          expect(result.status).toBe(409);
          expect(result.body.error).toMatch(/metastore.*new reader.*restricted execution path/i);
          expect(JSON.stringify(result.body)).not.toContain('private identifier');
        }
        expect(drift.body.code).toBe('STUDY_PLAN_DRIFT');
        expect(f.metastore).toHaveBeenCalledTimes(3);
        expectNoLaunch(f, h);
      }
    );

    function changeApproval(f: ReaderFixture, patch: Record<string, unknown>) {
      const record = JSON.parse(f.approval.body.toString()) as Record<string, unknown>;
      f.files.set(f.approval.path, Buffer.from(JSON.stringify({ ...record, ...patch })));
    }

    // Compare a fresh review with a previously signed one after the same change.
    async function expectBlocked(
      f: ReaderFixture,
      change: (fixture: ReaderFixture) => void,
      phase: (typeof phases)[number] = 'measurement'
    ) {
      const h = f.broker();
      const request = f.requests[phase];
      const prep = await h.callRoute(prepare, request);
      expect(prep.status, String(prep.body.error)).toBe(200);
      vi.mocked(h.oboRunSql).mockClear();
      vi.mocked(h.spApiCall).mockClear();
      change(f);
      const denied = await h.callRoute(prepare, request);
      const drift = await h.callRoute(confirm, {
        confirm_token: prep.body.confirm_token,
        acknowledge_unknown_cost: true,
      });
      expect([denied.status, drift.status]).toEqual([409, 409]);
      expect(denied.body.confirm_token).toBeUndefined();
      expect(denied.body.error).toMatch(/reader approval/i);
      expect(drift.body.code).toBe('STUDY_PLAN_DRIFT');
      expect(drift.body.error).toMatch(/reader approval/i);
      expectNoLaunch(f, h);
    }

    describe.each(['codex', 'claude-code'] as const)('%s', (harness) => {
      it.each(phases)('signs and dispatches %s with only the reviewed inputs', async (phase) => {
        const f = readerStudy(harness);
        const h = f.broker();
        const sign = vi.spyOn(h.confirmStore, 'sign');
        const request = f.requests[phase];
        const prep = await h.callRoute(prepare, request);
        expect(prep.status, String(prep.body.error)).toBe(200);
        expect(f.putStudioClaim).not.toHaveBeenCalled();
        expect(h.auditInserts).toHaveLength(0);
        expect(h.runNowCalls).toHaveLength(0);
        const measuring = phase === 'measurement';
        const checking = phase === 'check';
        const arms = measuring ? [f.arm] : checking ? [] : calibration.params.arms;
        const binding = {
          ...f.binding,
          study_run_kind: measuring ? 'measurement' : 'calibration',
          study_suite_digest: CAL_SUITE_DIGEST,
        };
        const [signed] = sign.mock.calls[0];
        expect(signed.study_binding).toStrictEqual(binding);
        expect(h.studySqlQueries[0].statement).toMatch(
          /study_lock_digest,\s*purpose_brief_json,\s*owner_user,\s*study_locked_by/i
        );
        expect(prep.body.card).toMatchObject({
          arms,
          studio_once: true,
          study_binding: binding,
          params_sha256: signed.params_sha256,
        });
        if (measuring) {
          expect(signed.validated_params?.arms).toStrictEqual(arms);
          expect(signed.params_summary).toContain('isolated_readers=' + f.pair);
        } else {
          expect(JSON.stringify([signed, prep.body.card])).not.toContain(f.pair);
        }
        const result = await h.callRoute(confirm, {
          confirm_token: prep.body.confirm_token,
          acknowledge_unknown_cost: true,
        });
        expect(result.status, String(result.body.error)).toBe(200);
        expect(h.runNowCalls).toHaveLength(1);
        const [run] = h.runNowCalls;
        expect(run.job_id).toBe(checking ? 9001 : harness === 'codex' ? 4002 : 4001);
        expect(run.idempotency_token).toMatch(/^[a-f0-9]{64}$/);
        if (checking) {
          expect(run.job_parameters).toStrictEqual({ suite, dry_run: 'false' });
        } else {
          const params = run.job_parameters as Record<string, string>;
          expect({ ...params, arms: JSON.parse(params.arms) as unknown }).toStrictEqual({
            ...binding,
            study_revision: String(binding.study_revision),
            suite,
            arms,
            attempts: '3',
            n_concurrent: '2',
            model: f.sealed.arms_plan.current_model,
            shipped_components: 'none',
            variant: 'study:explicit-components',
            ...(harness === 'codex' && { reasoning_effort: 'high' }),
          });
        }
        expect(f.putStudioClaim).toHaveBeenCalledTimes(1);
        expect(JSON.parse([...f.saved.values()][0].toString())).toStrictEqual({
          actionId: result.body.action_id,
          paramsDigest: signed.params_sha256,
        });
        expect(h.auditInserts.map((row) => row.status)).toEqual(['started', 'succeeded']);
        expect(h.auditInserts.map((row) => row.params_summary)).toEqual([signed.params_summary, signed.params_summary]);
        for (const path of [f.profilePath, f.approval.path, f.statusPath]) {
          expect(f.readReaderFile.mock.calls.filter(([file]) => file === path)).toHaveLength(2);
        }
        const exposed = JSON.stringify([signed, prep.body.card, run, h.auditInserts, result.body]);
        for (const value of [
          applicationId,
          groupId,
          'original.sales.orders',
          'modeled.sales.orders',
          'grading.private.answers',
        ]) {
          expect(exposed).not.toContain(value);
        }
      });
    });

    it('reserves the measurement once across independently signed manual and guided reviews', async () => {
      const f = readerStudy();
      const first = f.broker();
      const second = f.broker();
      const { action_name, params } = f.requests.measurement;
      const manual = await first.callRoute(prepare, { action_name, params });
      const guided = await second.callRoute(prepare, f.requests.measurement);
      expect([manual.status, guided.status]).toEqual([200, 200]);
      expect(f.saved.size).toBe(0);
      const launch = await first.callRoute(confirm, {
        confirm_token: manual.body.confirm_token,
        acknowledge_unknown_cost: true,
      });
      expect(launch.status).toBe(200);
      expect(first.runNowCalls[0].idempotency_token).toMatch(/^[a-f0-9]{64}$/);
      const duplicate = await second.callRoute(confirm, {
        confirm_token: guided.body.confirm_token,
        acknowledge_unknown_cost: true,
      });
      expect(duplicate.status).toBe(503);
      expect(f.putStudioClaim).toHaveBeenCalledTimes(2);
      expect(f.saved.size).toBe(1);
      expect(second.runNowCalls).toHaveLength(0);
    });

    it.each(phases)('requires an unused owner approval for %s before spend, audit or dispatch', async (phase) => {
      await expectBlocked(readerStudy(), (f) => f.files.delete(f.approval.path), phase);
      await expectBlocked(readerStudy(), (f) => changeApproval(f, { owner: '0'.repeat(64) }), phase);
    });

    const changes: [string, (f: ReaderFixture) => void][] = [
      ['missing profile', (f) => f.files.delete(f.profilePath)],
      [
        'different profile bytes',
        (f) => f.files.set(f.profilePath, Buffer.concat([f.files.get(f.profilePath)!, Buffer.from('\n')])),
      ],
      ['approval for a different pair', (f) => changeApproval(f, { pair: ALT_SUITE_DIGEST })],
      ['approval for another lock', (f) => changeApproval(f, { lock: ALT_SUITE_DIGEST })],
      ['approval for an older revision', (f) => changeApproval(f, { revision: f.sealed.revision_num - 1 })],
      ['unexpected approval field', (f) => changeApproval(f, { application_id: applicationId })],
      [
        'a different owner with their own valid approval',
        (f) => {
          f.sealed.owner_user = 'other@example.com';
          f.sealed.study_locked_by = f.sealed.owner_user;
          const approval = readerApproval(TEST_ENV, f.sealed, f.pair);
          f.files.set(approval.path, approval.body);
        },
      ],
      [
        'different sealer',
        (f) => {
          f.sealed.study_locked_by = 'other@example.com';
        },
      ],
      [
        'different requested harness',
        (f) => {
          f.sealed.purpose_brief!.execution!.harness = 'claude-code';
        },
      ],
      [
        'missing data purpose',
        (f) => {
          f.sealed.purpose_brief = null;
        },
      ],
      [
        'already released readers',
        (f) =>
          f.files.set(
            f.statusPath,
            Buffer.from(
              JSON.stringify({
                version: 1,
                pair: f.pair,
                revision: f.sealed.revision_num,
                lock: f.sealed.study_lock_digest,
                state: 'released',
              })
            )
          ),
      ],
    ];
    it.each(changes)('stops preparation and confirmation for %s', async (_label, change) => {
      await expectBlocked(readerStudy(), change);
    });

    it('requires an explicit native harness even for the default Claude profile', async () => {
      await expectBlocked(readerStudy('claude-code'), (f) => {
        Object.assign(f.sealed.purpose_brief!.execution!, { harness: 'unknown' });
      });
    });

    it('requires the entire access window to fit, even while the signed review is still fresh', async () => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        await expectBlocked(readerStudy(), () => clock.mockReturnValue(now + 60_000));
      } finally {
        clock.mockRestore();
      }
    });

    it.each([
      { warehouse_id: 'fedcba9876543210' },
      { workspace_id: '777' },
      { suite: 'envs/dev/suites/other.yaml' },
      { application_id: applicationId },
    ])('refuses an invalid profile even with matching bytes in the lock and approval (%j)', async (changes) => {
      const f = readerStudy('codex', changes);
      const h = f.broker();
      const denied = await h.callRoute(prepare, f.requests.measurement);
      expect(denied.status).toBe(409);
      expect(denied.body.error).toMatch(/reader approval/i);
      expect(denied.body.confirm_token).toBeUndefined();
      expectNoLaunch(f, h);
    });

    it('checks the submitted digest and harness against the approved lock before spending', async () => {
      const f = readerStudy();
      const h = f.broker();
      const request = f.requests.measurement;
      const other = { ...request, params: { ...request.params, arms: [{ ...f.arm, reader_pair: ALT_SUITE_DIGEST }] } };
      const digest = await h.callRoute(prepare, other);
      expect(digest.status).toBe(409);
      expect(digest.body.error).toMatch(/candidate arms/i);
      const { reasoning_effort: _effort, ...common } = request.params;
      const harness = await h.callRoute(prepare, {
        ...request,
        params: { ...common, job_key: 'cap_harbor_regression', model: DEFAULT_MODEL },
      });
      expect(harness.status).toBe(409);
      expect(harness.body.error).toMatch(/job_key mismatch/i);
      expectNoLaunch(f, h);
    });

    it('refuses client-selected identities, unknown fields and malformed reader pins before study lookup', async () => {
      const f = readerStudy();
      const h = f.broker();
      const { measurement: request } = f.requests;
      for (const override of [
        { application_id: applicationId },
        { temporary_group_id: groupId },
        { reader_name: 'other' },
      ]) {
        for (const launch of Object.values(f.requests)) {
          const response = await h.callRoute(prepare, { ...launch, params: { ...launch.params, ...override } });
          expect(response.status).toBe(400);
        }
        const params = { ...request.params, arms: [{ ...f.arm, ...override }] };
        expect((await h.callRoute(prepare, { ...request, params })).status).toBe(400);
      }
      for (const reader_pair of ['A'.repeat(64), 'a'.repeat(63), '', null]) {
        const params = { ...request.params, arms: [{ ...f.arm, reader_pair }] };
        expect((await h.callRoute(prepare, { ...request, params })).status).toBe(400);
      }
      expect(h.studySqlQueries).toHaveLength(0);
      expect(f.readReaderFile).not.toHaveBeenCalled();
      expectNoLaunch(f, h);
    });

    it.each([{ reader_pair: ALT_SUITE_DIGEST }, { application_id: applicationId }, { temporary_group_id: groupId }])(
      'refuses reader overrides at confirmation (%j)',
      async (override) => {
        const f = readerStudy();
        const h = f.broker();
        const prep = await h.callRoute(prepare, f.requests.measurement);
        expect(prep.status).toBe(200);
        vi.mocked(h.oboRunSql).mockClear();
        vi.mocked(h.spApiCall).mockClear();
        const denied = await h.callRoute(confirm, {
          confirm_token: prep.body.confirm_token,
          acknowledge_unknown_cost: true,
          ...override,
        });
        expect(denied.status).toBe(400);
        expectNoLaunch(f, h);
      }
    );
  });

  it('reviews four workers for calibration only and reserves the same launch across worker counts', async () => {
    const sealed = makeSealedStudy({ n_concurrent: 2 });
    const { putStudioClaim, saved } = storage();
    const broker = () => createStudyHarness({ getStudy: () => sealed, putStudioClaim });
    const first = broker();
    const controls = [
      { name: 'aa-null', variant: 'cal:aa-null' },
      { name: 'known-bad', variant: 'cal:known-bad' },
    ];
    const prep = await first.callRoute(prepare, {
      ...calibration,
      params: { ...calibration.params, n_concurrent: 4 },
    });
    expect(prep.status).toBe(200);
    expect(prep.body.card).toMatchObject({
      studio_once: true,
      calibration_mode: true,
      study_binding: { study_run_kind: 'calibration', study_lock_digest: sealed.study_lock_digest },
      attempts: sealed.arms_plan.attempts,
      n_concurrent: 4,
      arms: controls,
    });
    const receipt = await first.callRoute(confirm, { confirm_token: prep.body.confirm_token });
    expect(receipt).toMatchObject({ status: 200, body: { run_id: '888001' } });
    expect(first.runNowCalls).toHaveLength(1);
    expect(first.runNowCalls[0].idempotency_token).toMatch(/^[a-f0-9]{64}$/);
    const params = first.runNowCalls[0].job_parameters as Record<string, string>;
    expect(params).toMatchObject({
      study_run_kind: 'calibration',
      study_lock_digest: sealed.study_lock_digest,
      attempts: String(sealed.arms_plan.attempts),
      n_concurrent: '4',
    });
    expect(JSON.parse(params.arms)).toEqual(controls);
    expect(first.auditInserts[1]).toMatchObject({
      status: 'succeeded',
      action_id: receipt.body.action_id,
      result_run_id: receipt.body.run_id,
    });

    // A fresh review on another broker changes the signed inputs, but cannot reserve this decision twice.
    const second = broker();
    const retry = await second.callRoute(prepare, calibration);
    expect(retry.status).toBe(200);
    expect(retry.body.card).toMatchObject({ n_concurrent: 2, attempts: sealed.arms_plan.attempts, arms: controls });
    expect((await second.callRoute(confirm, { confirm_token: retry.body.confirm_token })).status).toBe(503);
    expect(second.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
    expect(second.auditInserts[0].params_sha256).not.toBe(first.auditInserts[0].params_sha256);
    expect(second.runNowCalls).toHaveLength(0);
    expect(putStudioClaim).toHaveBeenCalledTimes(2);
    expect(saved.size).toBe(1);
    expect(JSON.parse([...saved.values()][0].toString())).toEqual({
      actionId: receipt.body.action_id,
      paramsDigest: first.auditInserts[0].params_sha256,
    });
  });

  it('refuses four workers for a measurement sealed at two even with a passing calibration receipt', async () => {
    const sealed = makeSealedStudy({ n_concurrent: 2 });
    const { putStudioClaim } = storage();
    const h = createStudyHarness({ getStudy: () => sealed, getCalibration, putStudioClaim });
    const refused = await h.callRoute(prepare, { ...measurement, params: { ...measurement.params, n_concurrent: 4 } });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/n_concurrent/);
    expect(refused.body.confirm_token).toBeUndefined();
    expect(putStudioClaim).not.toHaveBeenCalled();
    expect(h.runNowCalls).toHaveLength(0);

    const prep = await h.callRoute(prepare, measurement);
    expect(prep.status).toBe(200);
    expect((await h.callRoute(confirm, { confirm_token: prep.body.confirm_token })).status).toBe(200);
    expect(h.runNowCalls).toHaveLength(1);
    expect(h.runNowCalls[0].job_parameters).toMatchObject({
      study_run_kind: 'measurement',
      study_suite_digest: CAL_SUITE_DIGEST,
      n_concurrent: '2',
    });
  });

  it.each([check, calibration, measurement])(
    'protects independently prepared $action_name confirmations across app processes and mode switches',
    async (request) => {
      const { putStudioClaim, saved } = storage();
      const brokers = [1, 2].map(() => createStudyHarness({ getStudy, getCalibration, putStudioClaim }));
      const cards = await Promise.all(brokers.map((h) => h.callRoute(prepare, request)));
      for (const card of cards) {
        expect(card.status).toBe(200);
        expect(card.body.card).toMatchObject({ studio_once: true });
      }
      expect(saved.size).toBe(0);
      // Neither confirmation repeats the flag. The signed card must preserve it.
      const outcomes = await Promise.all(
        brokers.map((h, index) => h.callRoute(confirm, { confirm_token: cards[index].body.confirm_token }))
      );
      expect(outcomes.map((o) => o.status).sort()).toEqual([200, 503]);
      const calls = brokers.flatMap((h) => h.runNowCalls);
      expect(calls).toHaveLength(1);
      expect(calls[0].idempotency_token).toMatch(/^[a-f0-9]{64}$/);
      expect(calls[0].job_parameters).not.toHaveProperty('studio_once');
      for (const h of brokers) {
        expect(h.auditInserts.map((row) => row.status)).toEqual([
          'started',
          h.runNowCalls.length ? 'succeeded' : 'refused',
        ]);
        expect(h.auditInserts[1].action_id).toBe(h.auditInserts[0].action_id);
      }
      expect(saved.size).toBe(1);
      const record = JSON.parse([...saved.values()][0].toString()) as Record<string, unknown>;
      expect(Object.keys(record).sort()).toEqual(['actionId', 'paramsDigest']);
    }
  );
  it.each([
    { reason: 'daily cap', dailySpend: [0, 0, 101], status: 403 },
    { reason: 'unreadable spend', dailySpend: [0, 0, -1], status: 502 },
    { reason: 'active run', activeRuns: [false, false, true], status: 409 },
  ])('leaves the locked measurement available for fresh review after a final $reason refusal', async (race) => {
    const { putStudioClaim } = storage();
    const h = createStudyHarness({ getStudy, getCalibration, putStudioClaim, ...race });
    const first = await h.callRoute(prepare, measurement);
    const consent = { confirm_token: first.body.confirm_token };
    expect((await h.callRoute(confirm, consent)).status).toBe(race.status);
    expect(putStudioClaim).not.toHaveBeenCalled();
    expect(h.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
    expect((await h.callRoute(confirm, consent)).status).not.toBe(200);
    expect(h.runNowCalls).toHaveLength(0);
    const next = await h.callRoute(prepare, measurement);
    expect((await h.callRoute(confirm, { confirm_token: next.body.confirm_token })).status).toBe(200);
    expect(putStudioClaim).toHaveBeenCalledTimes(1);
    expect(h.runNowCalls).toHaveLength(1);
  });
  it('separates the three decisions, preserves manual repeats and rejects a client-selected idempotency token', async () => {
    const { putStudioClaim, saved } = storage();
    const h = createStudyHarness({ getStudy, getCalibration, putStudioClaim });
    for (const request of [check, calibration, measurement]) {
      const card = await h.callRoute(prepare, request);
      const consent = { confirm_token: card.body.confirm_token, studio_once: true };
      const before = h.runNowCalls.length;
      const override = await h.callRoute(confirm, { ...consent, idempotency_token: 'ignore-this' });
      expect(override.status).toBe(400);
      expect(h.runNowCalls).toHaveLength(before);
      expect(putStudioClaim).toHaveBeenCalledTimes(before);
      const receipt = await h.callRoute(confirm, consent);
      expect(receipt.status).toBe(200);
    }
    expect(saved.size).toBe(3);
    expect(new Set(h.runNowCalls.map((call) => call.idempotency_token)).size).toBe(3);
    expect(h.runNowCalls.every((call) => call.idempotency_token !== 'ignore-this')).toBe(true);
    const manual = await h.callRoute(prepare, { action_name: measurement.action_name, params: measurement.params });
    expect(manual.body.card).not.toHaveProperty('studio_once');
    expect((await h.callRoute(confirm, { confirm_token: manual.body.confirm_token })).status).toBe(200);
    expect(h.runNowCalls[3]).not.toHaveProperty('idempotency_token');
    expect(putStudioClaim).toHaveBeenCalledTimes(3);
  });
  it('keeps an ambiguous submission reserved after restart and blocks a second dispatch from chat', async () => {
    const { putStudioClaim } = storage();
    const first = createStudyHarness({ getStudy, getCalibration, putStudioClaim, loseResponse: true });
    const second = createStudyHarness({ getStudy, getCalibration, putStudioClaim });
    const card = await first.callRoute(prepare, measurement);
    expect((await first.callRoute(confirm, { confirm_token: card.body.confirm_token })).status).toBe(502);
    expect(first.runNowCalls).toHaveLength(1);
    const retry = await second.callRoute(prepare, { action_name: measurement.action_name, params: measurement.params });
    const failed = await second.callRoute(confirm, { confirm_token: retry.body.confirm_token, studio_once: true });
    expect(failed.status).toBe(503);
    expect(second.runNowCalls).toHaveLength(0);
    expect(second.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
  });
  it('fails closed before dispatch on an invalid reservation or unavailable storage', async () => {
    const h = createStudyHarness({
      getStudy,
      getCalibration,
      putStudioClaim: () => Promise.reject(new Error('unavailable')),
    });
    for (const invalid of [
      { ...measurement, studio_once: 'true' },
      { ...measurement, params: { ...measurement.params, study_id: undefined } },
      { ...check, params: { ...check.params, dry_run: true } },
    ]) {
      expect((await h.callRoute(prepare, invalid)).status).toBe(400);
    }
    const card = await h.callRoute(prepare, measurement);
    expect((await h.callRoute(confirm, { confirm_token: card.body.confirm_token })).status).toBe(503);
    expect(h.runNowCalls).toHaveLength(0);
    expect(h.auditInserts.map((row) => row.status)).toEqual(['started', 'refused']);
  });
});

describe('Next12 Head 1: Study run binding in broker.ts (G1–G5)', () => {
  it('G1: refuses orphan study provenance fields without study_id', async () => {
    const h = createStudyHarness();
    const res = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Orphan digest attempt',
        value_card_digest: 'a'.repeat(64),
      },
    });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/require study_id/i);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('G1: refuses study_run_kind contradicting calibration_mode', async () => {
    const spec = makeSealedStudy();
    const h = createStudyHarness({ getStudy: () => spec });
    const res = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: buildCalibrationArmsPreset({ knownBad: { variant: 'cal:known-bad' } }),
        attempts: 1,
        n_concurrent: 2,
        calibration_mode: true,
        reason: 'Contradictory kind',
        study_id: spec.study_id,
        study_run_kind: 'measurement',
      },
    });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/calibration_mode: true cannot be combined with study_run_kind/i);
  });

  it('G2: refuses missing, unsealed (draft), or server-digest-tampered study rows', async () => {
    // Missing study
    const hMissing = createStudyHarness({ getStudy: () => null });
    const rMissing = await hMissing.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        model: DEFAULT_MODEL,
        reason: 'Missing study',
        study_id: 'study-does-not-exist',
      },
    });
    expect(rMissing.status).toBe(404);
    expect(String(rMissing.body.error)).toMatch(/not found/i);

    // Unsealed draft
    const draft = makeSealedStudy({ status: 'draft' });
    const hDraft = createStudyHarness({ getStudy: () => draft });
    const rDraft = await hDraft.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        model: DEFAULT_MODEL,
        reason: 'Draft study',
        study_id: draft.study_id,
      },
    });
    expect(rDraft.status).toBe(409);
    expect(String(rDraft.body.error)).toMatch(/not sealed/i);

    // Tampered stored study_lock_digest (stored digest != recomputed SHA-256 of JSON)
    const tampered = makeSealedStudy({ tamperStoredLockDigest: 'f'.repeat(64) });
    const hTamper = createStudyHarness({ getStudy: () => tampered });
    const rTamper = await hTamper.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        model: DEFAULT_MODEL,
        reason: 'Tampered lock digest',
        study_id: tampered.study_id,
      },
    });
    expect(rTamper.status).toBe(409);
    expect(String(rTamper.body.error)).toMatch(/digest integrity/i);
  });

  it('G3: refuses mismatched suite, job_key, attempts, current_model, or candidate arms vs locked arms_plan', async () => {
    const spec = makeSealedStudy({ attempts: 3, current_model: DEFAULT_MODEL, candidateModel: ALT_MODEL });
    const cal: CalReceiptFixture = {
      calibration_id: 'cal-1',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'pass',
    };
    const h = createStudyHarness({ getStudy: () => spec, getCalibration: () => cal });

    const baseParams = {
      job_key: 'cap_harbor_regression',
      suite: DEFAULT_SUITE,
      arms: [{ name: 'cand-a', model: ALT_MODEL }],
      attempts: 3,
      n_concurrent: 2,
      model: DEFAULT_MODEL,
      reason: 'Locked check',
      study_id: spec.study_id,
      study_revision: spec.revision_num,
      value_card_digest: spec.value_card_digest,
      study_lock_digest: spec.study_lock_digest,
    };

    // Wrong suite
    const rSuite = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, suite: 'suites/calibrated.yaml' },
    });
    expect(rSuite.status).toBe(409);
    expect(String(rSuite.body.error)).toMatch(/Suite mismatch/i);

    // Wrong job_key
    const rJob = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        ...baseParams,
        job_key: 'cap_harbor_codex',
        model: CODEX_MODEL,
        arms: [{ name: 'cand-a', model: 'openai/test_cat.cap_gateway.coding_alt' }],
      },
    });
    expect(rJob.status).toBe(409);
    expect(String(rJob.body.error)).toMatch(/job_key mismatch/i);

    // Wrong attempts
    const rAttempts = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, attempts: 1 },
    });
    expect(rAttempts.status).toBe(409);
    expect(String(rAttempts.body.error)).toMatch(/attempts/i);

    // Wrong current model
    const rModel = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, model: ALT_MODEL, arms: [{ name: 'cand-a', model: DEFAULT_MODEL }] },
    });
    expect(rModel.status).toBe(409);
    expect(String(rModel.body.error)).toMatch(/current model/i);

    // Wrong candidate arms
    const rArms = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, arms: [{ name: 'cand-b', model: ALT_MODEL }] },
    });
    expect(rArms.status).toBe(409);
    expect(String(rArms.body.error)).toMatch(/candidate arms do not match/i);
  });

  it.each(['calibration', 'measurement'] as const)(
    'keeps the Job default model implicit and rejects unsealed overrides before spend during %s',
    async (study_run_kind) => {
      const study = makeSealedStudy({ current_model: null });
      const h = createStudyHarness({
        getStudy: () => study,
        getCalibration: () => ({
          calibration_id: 'cal-default',
          suite_digest: CAL_SUITE_DIGEST,
          overall_trust_status: 'pass',
        }),
      });
      const calibration = study_run_kind === 'calibration';
      const prepare = (patch: Record<string, unknown> = {}) =>
        h.callRoute('POST /api/cc/actions/prepare', {
          action_name: 'launch_eval_run',
          params: {
            job_key: study.arms_plan.job_key,
            suite: DEFAULT_SUITE,
            study_id: study.study_id,
            study_run_kind,
            calibration_mode: calibration,
            arms: calibration ? buildCalibrationArmsPreset({ knownBad: { model: ALT_MODEL } }) : study.arms_plan.arms,
            attempts: calibration ? 1 : 3,
            n_concurrent: 2,
            ...patch,
          },
        });
      for (const patch of [
        { model: DEFAULT_MODEL },
        { variant: 'other' },
        { skills: '' },
        { mcp_servers: '' },
        { variant: 'other', subagents_dir: '/Volumes/test_cat/cap_evals/study_config/subagents/extra' },
        { pre_registered_claim: 'safe' },
      ]) {
        expect((await prepare(patch)).status, JSON.stringify(patch)).toBe(409);
      }
      expect(h.spApiCall).not.toHaveBeenCalled();
      expect(h.oboRunSql).not.toHaveBeenCalledWith(expect.stringMatching(/COALESCE\(SUM\(/i), expect.anything());
      const prep = await prepare();
      expect(prep.status).toBe(200);
      expect(h.spApiCall).toHaveBeenCalledWith(
        'GET',
        '/api/2.1/unity-catalog/model-services/test_cat.cap_gateway.coding_default'
      );
      expect((prep.body.card as { estimated_cost_usd: number }).estimated_cost_usd).toBeGreaterThan(0);
      const confirmed = await h.callRoute('POST /api/cc/actions/confirm', { confirm_token: prep.body.confirm_token });
      expect(confirmed.status).toBe(200);
      expect(h.runNowCalls).toHaveLength(1);
      expect(h.runNowCalls[0].job_parameters).not.toHaveProperty('model');
    }
  );

  it.each([false, true])('guards current-only studies (explicit=%s)', async (explicitComponents) => {
    const study = makeSealedStudy({ baselineOnly: true, explicitComponents });
    const h = createStudyHarness({
      getStudy: () => study,
      getCalibration: () => ({
        calibration_id: 'cal-current',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'pass',
      }),
    });
    const prepare = (patch: Record<string, unknown> = {}) =>
      h.callRoute('POST /api/cc/actions/prepare', {
        action_name: 'launch_eval_run',
        params: {
          job_key: study.arms_plan.job_key,
          suite: DEFAULT_SUITE,
          attempts: 3,
          n_concurrent: 2,
          arms: [],
          model: DEFAULT_MODEL,
          study_id: study.study_id,
          study_run_kind: 'measurement',
          reason: 'Measure current performance',
          ...(explicitComponents ? { shipped_components: 'none' } : {}),
          ...patch,
        },
      });
    expect((await prepare({ arms: [{ name: 'extra', model: ALT_MODEL }] })).status).toBe(409);
    expect((await prepare({ variant: 'other', skills: 'additional' })).status).toBe(explicitComponents ? 400 : 409);
    const prep = await prepare();
    expect(prep.status).toBe(200);
    expect(h.runNowCalls).toHaveLength(0);
    const confirmed = await h.callRoute('POST /api/cc/actions/confirm', { confirm_token: prep.body.confirm_token });
    expect(confirmed.status).toBe(200);
    expect(h.runNowCalls).toHaveLength(1);
    const params = h.runNowCalls[0].job_parameters;
    expect(params).toMatchObject({
      study_id: study.study_id,
      study_suite_digest: CAL_SUITE_DIGEST,
      study_run_kind: 'measurement',
      model: DEFAULT_MODEL,
    });
    expect(params).not.toHaveProperty('arms');
    expect(params).not.toHaveProperty('pre_registered_claim');
    if (explicitComponents) {
      expect(params).toMatchObject({ shipped_components: 'none', variant: 'study:explicit-components' });
    } else {
      expect(params).not.toHaveProperty('shipped_components');
      expect(params).not.toHaveProperty('variant');
    }
  });

  it.each(['cap_harbor_regression', 'cap_harbor_codex'] as const)(
    'binds both Layer B and measurement to the sealed component choice on %s',
    async (job_key) => {
      const model = job_key === 'cap_harbor_codex' ? CODEX_MODEL : DEFAULT_MODEL;
      const plan = (explicitComponents: boolean) =>
        makeSealedStudy({ job_key, current_model: model, explicitComponents });
      for (const study_run_kind of ['calibration', 'measurement'] as const) {
        const calibration = study_run_kind === 'calibration';
        let study = plan(true);
        const h = createStudyHarness({
          getStudy: () => study,
          getCalibration: () =>
            calibration
              ? null
              : {
                  calibration_id: 'cal-pass',
                  suite_digest: CAL_SUITE_DIGEST,
                  overall_trust_status: 'pass',
                },
        });
        const arms = calibration
          ? buildCalibrationArmsPreset({ knownBad: { variant: 'cal:known-bad' } })
          : study.arms_plan.arms;
        const prepare = (patch: Record<string, unknown> = {}) =>
          h.callRoute('POST /api/cc/actions/prepare', {
            action_name: 'launch_eval_run',
            params: {
              job_key,
              model,
              study_run_kind,
              arms,
              suite: DEFAULT_SUITE,
              study_id: study.study_id,
              attempts: calibration ? 1 : 3,
              n_concurrent: 2,
              ...(calibration ? { calibration_mode: true } : {}),
              shipped_components: 'none',
              ...patch,
            },
          });
        const confirm = (confirm_token: unknown) =>
          h.callRoute('POST /api/cc/actions/confirm', {
            confirm_token,
            acknowledge_unknown_cost: true,
          });
        const missing = await prepare({ shipped_components: undefined });
        expect(missing.status).toBe(409);
        expect(missing.body.error).toMatch(/shipped_components/);
        for (const override of [undefined, model.replace('coding_default', 'coding_alt')]) {
          const drift = await prepare({ model: override });
          expect(drift.status).toBe(409);
          expect(drift.body.error).toMatch(/current model/i);
        }
        if (job_key === 'cap_harbor_codex') {
          const effort = await prepare({ reasoning_effort: 'high' });
          expect(effort.status).toBe(409);
          expect(effort.body.error).toMatch(/reasoning_effort/);
        }
        const first = await prepare();
        expect(first.status).toBe(200);
        study = plan(false);
        const unexpected = await prepare();
        expect(unexpected.status).toBe(409);
        expect(unexpected.body.error).toMatch(/shipped_components/);
        const drift = await confirm(first.body.confirm_token);
        expect(drift.status).toBe(409);
        expect(drift.body.code).toBe('STUDY_PLAN_DRIFT');
        expect(h.auditInserts).toHaveLength(0);
        expect(h.runNowCalls).toHaveLength(0);

        study = plan(true);
        const prep = await prepare();
        expect(prep.status).toBe(200);
        const card = prep.body.card as Record<string, string>;
        expect(card.params_summary).toContain('shipped_components=none');
        expect(card.params_summary).toContain('variant=study:explicit-components');
        expect(card.spend_counting_note).toContain('excludes published skills and MCP servers');
        expect((await confirm(prep.body.confirm_token)).status).toBe(200);
        expect(h.runNowCalls).toHaveLength(1);
        expect(h.runNowCalls[0].job_id).toBe(job_key === 'cap_harbor_codex' ? 4002 : 4001);
        const params = h.runNowCalls[0].job_parameters as Record<string, string>;
        expect(params).toMatchObject({
          model,
          shipped_components: 'none',
          variant: 'study:explicit-components',
          study_lock_digest: study.study_lock_digest,
          study_run_kind,
        });
        expect(params).not.toHaveProperty('skills');
        expect(params).not.toHaveProperty('mcp_servers');
        expect(params).not.toHaveProperty('reasoning_effort');
        expect(JSON.parse(params.arms)).toEqual(arms);
        expect(h.auditInserts[0].params_summary).toBe(card.params_summary);
      }
    }
  );

  it('refuses unbound component choices, overrides on current, and caller use of the reserved variant', async () => {
    const study = makeSealedStudy({ explicitComponents: true });
    const h = createStudyHarness({ getStudy: () => study });
    for (const patch of [
      { study_id: undefined },
      { shipped_components: 'config' },
      { shipped_components: null },
      { shipped_components: 'none ' },
      { variant: 'other' },
      { variant: 'study:explicit-components' },
      { variant: 'study:explicit-components', shipped_components: undefined, study_id: undefined },
      { arms: [{ name: 'spoof', variant: 'study:explicit-components+arm:with-mcp' }], shipped_components: undefined },
      { skills: 'skills/docs/v1' },
      { mcp_servers: 'test_cat.tools.sql' },
    ]) {
      const res = await h.callRoute('POST /api/cc/actions/prepare', {
        action_name: 'launch_eval_run',
        params: {
          job_key: study.arms_plan.job_key,
          study_id: study.study_id,
          suite: DEFAULT_SUITE,
          arms: study.arms_plan.arms,
          attempts: 3,
          n_concurrent: 2,
          shipped_components: 'none',
          ...patch,
        },
      });
      expect(res.status).toBe(400);
    }
    expect(h.studySqlQueries).toHaveLength(0);
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('G4: Step 9 measurement launch requires pass/warn study_calibration_v1 receipt and binds study_suite_digest', async () => {
    const spec = makeSealedStudy();
    const baseParams = {
      job_key: 'cap_harbor_regression',
      suite: DEFAULT_SUITE,
      arms: [{ name: 'cand-a', model: ALT_MODEL }],
      attempts: 3,
      n_concurrent: 2,
      model: DEFAULT_MODEL,
      reason: 'Step 9 measurement',
      study_id: spec.study_id,
    };

    // Missing calibration receipt -> 409
    const hNoCal = createStudyHarness({ getStudy: () => spec, getCalibration: () => null });
    const rNoCal = await hNoCal.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: baseParams,
    });
    expect(rNoCal.status).toBe(409);
    expect(String(rNoCal.body.error)).toMatch(/calibration receipt required/i);

    const missingTime = createStudyHarness({
      getStudy: () => spec,
      getCalibration: () => ({
        calibration_id: 'cal-undated',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'pass',
        recorded_at: '',
      }),
    });
    const undated = await missingTime.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: baseParams,
    });
    expect(undated.status).toBe(409);
    expect(String(undated.body.error)).toMatch(/missing recorded_at/);

    // Failing calibration receipt -> 409
    const hFailCal = createStudyHarness({
      getStudy: () => spec,
      getCalibration: () => ({
        calibration_id: 'cal-fail',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'fail',
      }),
    });
    const rFailCal = await hFailCal.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: baseParams,
    });
    expect(rFailCal.status).toBe(409);
    expect(String(rFailCal.body.error)).toMatch(/pass or warn required/i);

    // Mismatched study_suite_digest -> 409
    const hPass = createStudyHarness({
      getStudy: () => spec,
      getCalibration: () => ({
        calibration_id: 'cal-pass',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'pass',
      }),
    });
    const rBadSuiteDigest = await hPass.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, study_suite_digest: ALT_SUITE_DIGEST },
    });
    expect(rBadSuiteDigest.status).toBe(409);
    expect(String(rBadSuiteDigest.body.error)).toMatch(/study_suite_digest mismatch/i);

    // Passing receipt -> prepare + confirm succeeds and forwards all 6 study_* Job parameters
    const prep = await hPass.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: baseParams,
    });
    expect(prep.body.error).toBeUndefined();
    expect(prep.status).toBe(200);
    const card = prep.body.card as Record<string, unknown>;
    expect(card.study_binding).toEqual({
      study_id: spec.study_id,
      study_revision: spec.revision_num,
      value_card_digest: spec.value_card_digest,
      study_lock_digest: spec.study_lock_digest,
      study_suite_digest: CAL_SUITE_DIGEST,
      study_run_kind: 'measurement',
    });

    const conf = await hPass.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(200);
    expect(hPass.runNowCalls).toHaveLength(1);
    const jobParams = (hPass.runNowCalls[0] as { job_parameters: Record<string, string> }).job_parameters;
    expect(jobParams.study_id).toBe(spec.study_id);
    expect(jobParams.study_revision).toBe(String(spec.revision_num));
    expect(jobParams.value_card_digest).toBe(spec.value_card_digest);
    expect(jobParams.study_lock_digest).toBe(spec.study_lock_digest);
    expect(jobParams.study_suite_digest).toBe(CAL_SUITE_DIGEST);
    expect(jobParams.study_run_kind).toBe('measurement');
    expect(jobParams).not.toHaveProperty('shipped_components');
    expect(jobParams).not.toHaveProperty('variant');
  });

  it('G5: TOCTOU drift between prepare and confirm returns 409 STUDY_PLAN_DRIFT with 0 jobs/run-now calls', async () => {
    let currentSpec = makeSealedStudy({ revision_num: 3 });
    let currentCal: CalReceiptFixture = {
      calibration_id: 'cal-pass',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'pass',
    };
    const h = createStudyHarness({
      getStudy: () => currentSpec,
      getCalibration: () => currentCal,
    });

    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        model: DEFAULT_MODEL,
        reason: 'Step 9 drift check',
        study_id: currentSpec.study_id,
      },
    });
    expect(prep.status).toBe(200);

    // Mutate the study in study_specs_v1 to rev 4 AFTER prepare, BEFORE confirm!
    currentSpec = makeSealedStudy({ revision_num: 4, attempts: 3 });
    currentCal = { ...currentCal, suite_digest: CAL_SUITE_DIGEST };

    const conf = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(409);
    expect(conf.body.code).toBe('STUDY_PLAN_DRIFT');
    expect(String(conf.body.error)).toMatch(/revision mismatch|drifted/i);
    expect(h.runNowCalls).toHaveLength(0);
    expect(h.auditInserts.filter((p) => p.status === 'started')).toHaveLength(0);
  });

  it('G5b: TOCTOU calibration suite_digest drift between prepare and confirm returns 409 STUDY_PLAN_DRIFT', async () => {
    const currentSpec = makeSealedStudy({ revision_num: 3 });
    let currentCal: CalReceiptFixture = {
      calibration_id: 'cal-1',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'pass',
    };
    const h = createStudyHarness({
      getStudy: () => currentSpec,
      getCalibration: () => currentCal,
    });

    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        model: DEFAULT_MODEL,
        reason: 'Step 9 cal drift check',
        study_id: currentSpec.study_id,
      },
    });
    expect(prep.status).toBe(200);

    // Calibration suite_digest changes AFTER prepare, BEFORE confirm!
    currentCal = {
      calibration_id: 'cal-2',
      suite_digest: ALT_SUITE_DIGEST,
      overall_trust_status: 'pass',
    };
    const conf = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(409);
    expect(conf.body.code).toBe('STUDY_PLAN_DRIFT');
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('Step 8 calibration launch binds study_run_kind="calibration" without requiring a prior calibration receipt', async () => {
    const spec = makeSealedStudy();
    const h = createStudyHarness({ getStudy: () => spec, getCalibration: () => null });

    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: buildCalibrationArmsPreset({ knownBad: { variant: 'cal:known-bad' } }),
        attempts: 1,
        n_concurrent: 2,
        calibration_mode: true,
        model: DEFAULT_MODEL,
        reason: 'Step 8 calibration',
        study_id: spec.study_id,
      },
    });
    expect(prep.status).toBe(200);
    const card = prep.body.card as Record<string, unknown>;
    expect(card.study_binding).toEqual({
      study_id: spec.study_id,
      study_revision: spec.revision_num,
      value_card_digest: spec.value_card_digest,
      study_lock_digest: spec.study_lock_digest,
      study_run_kind: 'calibration',
    });

    const conf = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(200);
    expect(h.runNowCalls).toHaveLength(1);
    const jobParams = (h.runNowCalls[0] as { job_parameters: Record<string, string> }).job_parameters;
    expect(jobParams.study_id).toBe(spec.study_id);
    expect(jobParams.study_revision).toBe(String(spec.revision_num));
    expect(jobParams.study_run_kind).toBe('calibration');
    expect(jobParams).not.toHaveProperty('shipped_components');
    expect(jobParams).not.toHaveProperty('variant');
    expect(jobParams.study_suite_digest).toBeUndefined();
  });

  it('launch_known_answer verifies optional study_id against study_specs_v1 at prepare and confirm', async () => {
    let currentSpec = makeSealedStudy({ revision_num: 2, explicitComponents: true });
    const h = createStudyHarness({ getStudy: () => currentSpec });

    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: {
        job_key: 'cap_known_answer',
        suite: DEFAULT_SUITE,
        reason: 'Step 8 Layer A',
        study_id: currentSpec.study_id,
        study_revision: 2,
      },
    });
    expect(prep.status).toBe(200);
    const card = prep.body.card as Record<string, unknown>;
    expect(card.study_binding).toEqual({
      study_id: currentSpec.study_id,
      study_revision: 2,
      value_card_digest: currentSpec.value_card_digest,
      study_lock_digest: currentSpec.study_lock_digest,
      study_run_kind: 'calibration',
    });

    // Drift between prepare and confirm on launch_known_answer also fails closed with STUDY_PLAN_DRIFT
    currentSpec = makeSealedStudy({ revision_num: 3 });
    const conf = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(409);
    expect(conf.body.code).toBe('STUDY_PLAN_DRIFT');
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('buildJobParameters and buildParamsSummary emit all 6 study_* fields cleanly', () => {
    const params = buildJobParameters({
      job_key: 'cap_harbor_regression',
      suite: DEFAULT_SUITE,
      arms: [],
      attempts: 3,
      n_concurrent: 2,
      reason: 'Study summary test',
      study_id: 'study-1',
      study_revision: 5,
      value_card_digest: '1'.repeat(64),
      study_lock_digest: '2'.repeat(64),
      study_suite_digest: '3'.repeat(64),
      study_run_kind: 'measurement',
    });
    expect(params.study_id).toBe('study-1');
    expect(params.study_revision).toBe('5');
    expect(params.value_card_digest).toBe('1'.repeat(64));
    expect(params.study_lock_digest).toBe('2'.repeat(64));
    expect(params.study_suite_digest).toBe('3'.repeat(64));
    expect(params.study_run_kind).toBe('measurement');

    const summary = buildParamsSummary(
      {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        arms: [],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Study summary test',
        study_id: 'study-1',
        study_revision: 5,
        value_card_digest: '1'.repeat(64),
        study_lock_digest: '2'.repeat(64),
        study_suite_digest: '3'.repeat(64),
        study_run_kind: 'measurement',
      },
      1.25
    );
    expect(summary.summary).toContain('study=study-1');
    expect(summary.summary).toContain('study_rev=5');
    expect(summary.summary).toContain('study_run_kind=measurement');
    expect(summary.summary).toContain('study_lock=222222222222');
    expect(summary.summary).toContain('study_suite=333333333333');
  });

  it('refuses n_concurrent mismatch against locked arms_plan.n_concurrent at prepare (409) and confirm (409 STUDY_PLAN_DRIFT), and allows exact match', async () => {
    let study = makeSealedStudy({ n_concurrent: 4 });
    const cal: CalReceiptFixture = {
      calibration_id: 'cal-conc-1',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'pass',
      recorded_at: '2026-12-13T12:00:00Z',
    };
    const h = createStudyHarness({
      getStudy: () => study,
      getCalibration: () => cal,
    });

    const baseParams = {
      job_key: 'cap_harbor_regression',
      suite: DEFAULT_SUITE,
      model: DEFAULT_MODEL,
      arms: [{ name: 'cand-a', model: ALT_MODEL }],
      attempts: 3,
      reason: 'Study concurrency test',
      study_id: study.study_id,
      study_revision: study.revision_num,
      value_card_digest: study.value_card_digest,
      study_lock_digest: study.study_lock_digest,
      study_run_kind: 'measurement',
    };

    // 1. Mismatched n_concurrent (2 vs locked 4) refused at prepare with 409
    const badPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, n_concurrent: 2 },
    });
    expect(badPrep.status).toBe(409);
    expect(typeof badPrep.body.error === 'string' ? badPrep.body.error : '').toMatch(/n_concurrent/i);

    // 2. Exact n_concurrent (4 === 4) prepares cleanly
    const okPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: { ...baseParams, n_concurrent: 4 },
    });
    expect(okPrep.status).toBe(200);

    // 3. Plan drifts before confirm (locked n_concurrent changes from 2 to 6) -> 409 STUDY_PLAN_DRIFT
    study = makeSealedStudy({ n_concurrent: 2 });
    const okPrep2 = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        ...baseParams,
        study_lock_digest: study.study_lock_digest,
        n_concurrent: 2,
      },
    });
    expect(okPrep2.status).toBe(200);
    study = makeSealedStudy({ n_concurrent: 6 });
    const driftedConfirm = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: String(okPrep2.body.confirm_token),
    });
    expect(driftedConfirm.status).toBe(409);
    expect(driftedConfirm.body.code).toBe('STUDY_PLAN_DRIFT');
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('refuses ambiguous duplicate latest revision_num rows with 409 (LIMIT 2 tie check) while accepting distinct revision rows', async () => {
    const rev3a = makeSealedStudy({ revision_num: 3 });
    const rev3b = makeSealedStudy({ revision_num: 3 });
    const rev2 = makeSealedStudy({ revision_num: 2 });
    const cal: CalReceiptFixture = {
      calibration_id: 'cal-rev-1',
      suite_digest: CAL_SUITE_DIGEST,
      overall_trust_status: 'pass',
      recorded_at: '2026-12-13T12:00:00Z',
    };
    let rows: SealedFixture[] = [rev3a, rev3b];
    const h = createStudyHarness({
      getStudyRows: () => rows,
      getCalibration: () => cal,
    });

    const dupPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        model: DEFAULT_MODEL,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Duplicate latest rev test',
        study_id: rev3a.study_id,
        study_revision: 3,
        value_card_digest: rev3a.value_card_digest,
        study_lock_digest: rev3a.study_lock_digest,
        study_run_kind: 'measurement',
      },
    });
    expect(dupPrep.status).toBe(409);
    expect(typeof dupPrep.body.error === 'string' ? dupPrep.body.error : '').toMatch(
      /Ambiguous latest study revision|duplicate revision_num/i
    );
    const specQ = h.studySqlQueries.find((q) => q.tbl.endsWith('.study_specs_v1'));
    expect(specQ?.statement).toContain('ORDER BY revision_num DESC, created_at DESC');
    expect(specQ?.statement).toContain('LIMIT 2');

    // Distinct revisions [rev3a, rev2] -> unambiguous, selects rev 3 and prepares cleanly
    rows = [rev3a, rev2];
    const okPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        model: DEFAULT_MODEL,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Distinct rev test',
        study_id: rev3a.study_id,
        study_revision: 3,
        value_card_digest: rev3a.value_card_digest,
        study_lock_digest: rev3a.study_lock_digest,
        study_run_kind: 'measurement',
      },
    });
    expect(okPrep.status).toBe(200);
  });

  it('refuses ambiguous tied latest Step 8 calibration receipts with 409 (LIMIT 2 recorded_at tie check) while accepting distinct timestamps', async () => {
    const study = makeSealedStudy({ revision_num: 3 });
    let calRows: CalReceiptFixture[] = [
      {
        calibration_id: 'cal-tie-a',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'pass',
        recorded_at: '2026-12-13T12:00:00Z',
      },
      {
        calibration_id: 'cal-tie-b',
        suite_digest: ALT_SUITE_DIGEST,
        overall_trust_status: 'fail',
        recorded_at: '2026-12-13T12:00:00Z',
      },
    ];
    const h = createStudyHarness({
      getStudy: () => study,
      getCalibrations: () => calRows,
    });

    const tiedPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        model: DEFAULT_MODEL,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Tied calibration receipt test',
        study_id: study.study_id,
        study_revision: 3,
        value_card_digest: study.value_card_digest,
        study_lock_digest: study.study_lock_digest,
        study_run_kind: 'measurement',
      },
    });
    expect(tiedPrep.status).toBe(409);
    expect(typeof tiedPrep.body.error === 'string' ? tiedPrep.body.error : '').toMatch(
      /unambiguous|tied or missing recorded_at/i
    );
    const calQ = h.studySqlQueries.find((q) => q.tbl.endsWith('.study_calibration_v1'));
    expect(calQ?.statement).toContain('ORDER BY recorded_at DESC');
    expect(calQ?.statement).toContain('LIMIT 2');
    expect(calQ?.params).toMatchObject({
      study_id: study.study_id,
      value_card_digest: study.value_card_digest,
      study_lock_digest: study.study_lock_digest,
    });

    // Distinct recorded_at timestamps -> unambiguous latest receipt passes
    calRows = [
      {
        calibration_id: 'cal-new',
        suite_digest: CAL_SUITE_DIGEST,
        overall_trust_status: 'pass',
        recorded_at: '2026-12-13T12:05:00Z',
      },
      {
        calibration_id: 'cal-old',
        suite_digest: ALT_SUITE_DIGEST,
        overall_trust_status: 'fail',
        recorded_at: '2026-12-13T12:00:00Z',
      },
    ];
    const okPrep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: DEFAULT_SUITE,
        model: DEFAULT_MODEL,
        arms: [{ name: 'cand-a', model: ALT_MODEL }],
        attempts: 3,
        n_concurrent: 2,
        reason: 'Distinct calibration receipt test',
        study_id: study.study_id,
        study_revision: 3,
        value_card_digest: study.value_card_digest,
        study_lock_digest: study.study_lock_digest,
        study_run_kind: 'measurement',
      },
    });
    expect(okPrep.status).toBe(200);
    // Confirm must re-read Step 8. A newer failure cannot fall back to the prepared pass.
    calRows = [{ ...calRows[1], calibration_id: 'cal-failed', recorded_at: '2026-12-13T12:06:00Z' }, calRows[0]];
    const blocked = await h.callRoute('POST /api/cc/actions/confirm', { confirm_token: okPrep.body.confirm_token });
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.error)).toMatch(/pass or warn required/i);
    expect(h.runNowCalls).toHaveLength(0);
  });
});
