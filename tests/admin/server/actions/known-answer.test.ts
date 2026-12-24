import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import type { AppActionsEnv, KitEnv } from '@app/server/kit';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_CALIBRATION_ARM_NAMES,
  ALLOWED_KNOWN_ANSWER_JOB_KEYS,
} from '@app/shared/action-types';
import {
  EXPECTED_KNOWN_ANSWER_JOB_NAME,
  buildCalibrationArmsPreset,
  buildKnownAnswerJobParameters,
} from '@app/server/actions/broker';
import { ActionConfirmStore } from '@app/server/actions/confirm';
import { registerActionRoutes } from '@app/server/actions/routes';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const JOBS_YML = path.join(REPO_ROOT, 'bundles/evals/resources/jobs.yml');
const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';

const TEST_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Workspace/kit',
  target: 'dev',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://example.databricks.com',
  warehouse: 'wh-123',
  workspaceId: '123',
};

const ENABLED_ACTIONS_ENV = (): AppActionsEnv => ({
  allowEvalLaunchRaw: 'true',
  maxLaunchUsdRaw: '30',
  dailyUsdCapRaw: '60',
});

const DEFAULT_PRICES_YAML = [
  'claude-sonnet-5-5:',
  '  input: 4.2965',
  '  cache_read: 0.1190',
  '  output: 10.8822',
  '  kind: list',
  '  source: "Databricks list rate"',
].join('\n');

type RouteHandler = (req: Request, res: Response) => unknown;

function resolveHarborPython(): string {
  const explicit = process.env.CAP_HARBOR_PYTHON?.trim();
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`CAP_HARBOR_PYTHON points to a nonexistent path: ${explicit}`);
    }
    return explicit;
  }
  const candidates = [path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python'), 'python3'];
  for (const bin of candidates) {
    if (bin === 'python3' || fs.existsSync(bin)) {
      return bin;
    }
  }
  throw new Error('Could not locate Python for cap_harbor.arms; set CAP_HARBOR_PYTHON.');
}

function createHarness(
  opts: {
    actionsEnv?: () => AppActionsEnv;
    oboUser?: string;
    isApprover?: boolean;
    dailySpentUsd?: number;
    activeRuns?: Array<Record<string, unknown>>;
    jobName?: string;
    jobRunAsSp?: string;
    insertError?: Error;
    runNowError?: Error;
    now?: () => number;
  } = {}
) {
  const routes = new Map<string, RouteHandler>();
  const rawApp: unknown = {
    get: (p: string, h: RouteHandler) => routes.set(`GET ${p}`, h),
    post: (p: string, h: RouteHandler) => routes.set(`POST ${p}`, h),
  };
  const app = rawApp as Application;

  let currentUser = opts.oboUser ?? 'approver@example.com';
  const sqlCalls: Array<{ statement: string; params: Record<string, string> }> = [];
  const runNowCalls: Array<Record<string, unknown>> = [];

  const oboRunSql: SqlRunner = vi.fn((statement: string, params: Record<string, string> = {}) => {
    sqlCalls.push({ statement, params });
    if (/SELECT\s+current_user\(\)/i.test(statement)) return Promise.resolve([[currentUser]]);
    if (/is_account_group_member/i.test(statement)) {
      return Promise.resolve([[opts.isApprover === false ? 'false' : 'true']]);
    }
    if (/read_files\(/i.test(statement) && /kill-switch\.json/i.test(statement)) {
      return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
    }
    if (/read_files\(/i.test(statement) && /coding-agent-config\.json/i.test(statement)) {
      return Promise.resolve([
        [
          JSON.stringify({
            enabled_agents: [{ agent: 'claude_code', config: { models: { model_services: ['coding_default'] } } }],
          }),
        ],
      ]);
    }
    if (/read_files\(/i.test(statement) && /prices\.yaml/i.test(statement)) {
      return Promise.resolve([[DEFAULT_PRICES_YAML]]);
    }
    if (/COALESCE\(SUM\(/i.test(statement)) {
      return Promise.resolve([[String(opts.dailySpentUsd ?? 0)]]);
    }
    if (/INSERT INTO/i.test(statement)) {
      if (opts.insertError && params.status === 'started') return Promise.reject(opts.insertError);
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  });

  const spApiCall: ApiCall = vi.fn(
    (method: string, apiPath: string, query?: Record<string, string>, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        });
      }
      if (method === 'GET' && apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
        return Promise.resolve({ config: { routing: { destinations: [{ name: 'models/claude-sonnet-5-5' }] } } });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
        const name = query?.name ?? '';
        return Promise.resolve({
          jobs: [
            {
              job_id: name === 'cap-known-answer' ? 9001 : 4001,
              settings: { name },
            },
          ],
        });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/get') {
        const isKa = query?.job_id === '9001';
        return Promise.resolve({
          job_id: Number(query?.job_id ?? 0),
          settings: {
            name: opts.jobName ?? (isKa ? 'cap-known-answer' : 'cap-harbor-regression'),
            run_as: { service_principal_name: opts.jobRunAsSp ?? EVAL_APP_ID },
          },
        });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/runs/list') {
        return Promise.resolve({ runs: opts.activeRuns ?? [] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as Record<string, unknown>);
        if (opts.runNowError) return Promise.reject(opts.runNowError);
        return Promise.resolve({ run_id: 777001 });
      }
      return Promise.reject(new Error(`Unexpected SP API call: ${method} ${apiPath}`));
    }
  );

  const asUser: AsUser = (_req, fn) => fn();
  const confirmStore = new ActionConfirmStore({ now: opts.now });

  registerActionRoutes(app, asUser, TEST_ENV, {
    spApiCall,
    oboApiCall: spApiCall,
    oboRunSql,
    confirmStore,
    actionsEnv: opts.actionsEnv ?? ENABLED_ACTIONS_ENV,
    now: opts.now,
    repoRoot: REPO_ROOT,
  });

  async function callRoute(
    routeKey: string,
    body?: unknown,
    headers: Record<string, string> = { 'x-cap-request': '1', 'content-type': 'application/json' }
  ) {
    const handler = routes.get(routeKey);
    if (!handler) throw new Error(`Route not found: ${routeKey}`);
    let statusCode = 200;
    let jsonBody: unknown = null;
    const rawReq: unknown = {
      body,
      query: {},
      params: {},
      header: (name: string) => headers[name.toLowerCase()],
      is: (type: string) => (headers['content-type'] ?? '').includes(type),
    };
    const rawRes: Record<string, unknown> = {};
    rawRes.setHeader = () => rawRes;
    rawRes.status = (code: number) => {
      statusCode = code;
      return rawRes;
    };
    rawRes.json = (payload: unknown) => {
      jsonBody = payload;
      return rawRes;
    };
    const resUnknown: unknown = rawRes;
    await handler(rawReq as Request, resUnknown as Response);
    return { status: statusCode, body: jsonBody as Record<string, unknown> };
  }

  return {
    callRoute,
    sqlCalls,
    runNowCalls,
    setUser: (u: string) => {
      currentUser = u;
    },
  };
}

describe('Studio P4-1: launch_known_answer broker action & non-circular calibration preset', () => {
  it('exposes launch_known_answer in closed ALLOWED_APP_ACTIONS and matches jobs.yml cap-known-answer contract', () => {
    expect(ALLOWED_APP_ACTIONS).toEqual(['launch_eval_run', 'launch_known_answer']);
    expect(ALLOWED_KNOWN_ANSWER_JOB_KEYS).toEqual(['cap_known_answer']);
    expect(EXPECTED_KNOWN_ANSWER_JOB_NAME).toBe('cap-known-answer');
    expect(ALLOWED_CALIBRATION_ARM_NAMES).toEqual(['aa-null', 'known-bad', 'known-good-oracle-hint']);

    const jobsYml = fs.readFileSync(JOBS_YML, 'utf8');
    const config = parseYaml(jobsYml) as {
      resources: { jobs: { cap_known_answer: { name: string; parameters: unknown[] } } };
    };
    const kaBlock = config.resources.jobs.cap_known_answer;
    expect(kaBlock.name).toBe('cap-known-answer');

    const jobParams = buildKnownAnswerJobParameters({
      job_key: 'cap_known_answer',
      suite: 'suites/calibrated.yaml',
      check_id: 'ka-study-01',
      suite_digest: 'b'.repeat(64),
      dry_run: true,
    });
    expect(jobParams).toEqual({
      suite: 'suites/calibrated.yaml',
      check_id: 'ka-study-01',
      suite_digest: 'b'.repeat(64),
      dry_run: 'true',
    });
    for (const key of Object.keys(jobParams)) {
      expect(kaBlock.parameters).toContainEqual(expect.objectContaining({ name: key }));
    }
  });

  it('prepares and confirms launch_known_answer with HMAC token, OBO audit-before-launch, and zero LLM spend', async () => {
    const h = createHarness();
    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: {
        job_key: 'cap_known_answer',
        suite: 'suites/calibrated.yaml',
        check_id: 'ka-step8-01',
        suite_digest: 'c'.repeat(64),
        dry_run: false,
        reason: 'Step 8 grader trust check',
      },
    });
    expect(prep.status).toBe(200);
    const card = prep.body.card as Record<string, unknown>;
    expect(card.action_name).toBe('launch_known_answer');
    expect(card.job_key).toBe('cap_known_answer');
    expect(card.estimated_cost_usd).toBe(0);
    expect(card.requires_unknown_cost_ack).toBe(false);
    expect(typeof prep.body.confirm_token).toBe('string');

    const conf = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(conf.status).toBe(200);
    expect(conf.body.action_name).toBe('launch_known_answer');
    expect(conf.body.job_key).toBe('cap_known_answer');
    expect(conf.body.run_id).toBe('777001');
    expect(h.runNowCalls).toHaveLength(1);
    expect(h.runNowCalls[0]).toEqual({
      job_id: 9001,
      job_parameters: {
        suite: 'suites/calibrated.yaml',
        check_id: 'ka-step8-01',
        suite_digest: 'c'.repeat(64),
        dry_run: 'false',
      },
    });

    // Audit rows: started BEFORE run-now, then succeeded
    const inserts = h.sqlCalls.filter((c) => /INSERT INTO/i.test(c.statement));
    expect(inserts.map((i) => i.params.status)).toEqual(['started', 'succeeded']);
    expect(inserts[0].params.action_name).toBe('launch_known_answer');

    // Replay MUST be refused with 409
    const replay = await h.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep.body.confirm_token,
    });
    expect(replay.status).toBe(409);
  });

  it('refuses launch_known_answer on CSRF, unknown/forbidden params, wrong job_key, non-approver, daily cap, active run, wrong user, and audit failure', async () => {
    // Missing CSRF header
    const h = createHarness();
    const noCsrf = await h.callRoute(
      'POST /api/cc/actions/prepare',
      { action_name: 'launch_known_answer', params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' } },
      { 'content-type': 'application/json' }
    );
    expect(noCsrf.status).toBe(400);

    // Unknown param
    const unknownParam = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml', bogus: '1' },
    });
    expect(unknownParam.status).toBe(400);

    // Forbidden key (job_id)
    const forbidden = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml', job_id: 123 },
    });
    expect(forbidden.status).toBe(400);

    // Wrong job_key
    const wrongKey = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_harbor_regression', suite: 'suites/calibrated.yaml' },
    });
    expect(wrongKey.status).toBe(400);

    // Invalid suite_digest
    const badDigest = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml', suite_digest: 'not-hex' },
    });
    expect(badDigest.status).toBe(400);

    // Non-approver refused 403
    const hNonApprover = createHarness({ isApprover: false });
    const nonApproverRes = await hNonApprover.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(nonApproverRes.status).toBe(403);

    // Daily spend already over cap -> 403
    const hOverCap = createHarness({ dailySpentUsd: 65 });
    const overCapRes = await hOverCap.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(overCapRes.status).toBe(403);

    // Active run -> 409
    const hActive = createHarness({ activeRuns: [{ run_id: 555, state: { life_cycle_state: 'RUNNING' } }] });
    const activeRes = await hActive.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(activeRes.status).toBe(409);

    // Wrong user cannot confirm another user's token (403)
    const prep = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(prep.status).toBe(200);
    h.setUser('other-approver@example.com');
    const wrongUser = await h.callRoute('POST /api/cc/actions/confirm', { confirm_token: prep.body.confirm_token });
    expect(wrongUser.status).toBe(403);

    // Failed 'started' audit insert MUST NEVER call jobs/run-now
    const hAuditFail = createHarness({ insertError: new Error('warehouse unavailable') });
    const prep2 = await hAuditFail.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(prep2.status).toBe(200);
    const confFail = await hAuditFail.callRoute('POST /api/cc/actions/confirm', {
      confirm_token: prep2.body.confirm_token,
    });
    expect(confFail.status).toBeGreaterThanOrEqual(400);
    expect(hAuditFail.runNowCalls).toHaveLength(0);

    // Disabled CAP_ALLOW_EVAL_LAUNCH -> 403
    const hDisabled = createHarness({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'false', maxLaunchUsdRaw: '30', dailyUsdCapRaw: '60' }),
    });
    const disabledRes = await hDisabled.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(disabledRes.status).toBe(403);

    // SP job name mismatch -> 409 (cannot launch arbitrary job)
    const hWrongJob = createHarness({ jobName: 'cap-deploy-prod' });
    const wrongJobRes = await hWrongJob.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(wrongJobRes.status).toBe(409);

    // SP run_as mismatch -> 409
    const hWrongSp = createHarness({ jobRunAsSp: '99999999-9999-9999-9999-999999999999' });
    const wrongSpRes = await hWrongSp.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(wrongSpRes.status).toBe(409);

    // Expired token -> 410
    let clock = 1_700_000_000_000;
    const hExp = createHarness({ now: () => clock });
    const prepExp = await hExp.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_known_answer',
      params: { job_key: 'cap_known_answer', suite: 'suites/calibrated.yaml' },
    });
    expect(prepExp.status).toBe(200);
    clock += 11 * 60 * 1000;
    const expRes = await hExp.callRoute('POST /api/cc/actions/confirm', { confirm_token: prepExp.body.confirm_token });
    expect(expRes.status).toBe(410);
  });

  it('builds single-window calibration preset (current / aa-null / known-bad + optional known-good-oracle-hint), parses with live Python arms.py, and refuses study arms', async () => {
    const preset3 = buildCalibrationArmsPreset({
      knownBad: { variant: 'cal:known-bad' },
    });
    expect(preset3.map((a) => a.name)).toEqual(['aa-null', 'known-bad']);

    const preset4 = buildCalibrationArmsPreset({
      knownBad: { skills: 'degraded/v0' },
      knownGoodOracleHint: { skills: 'oracle-hint/v1' },
    });
    expect(preset4.map((a) => a.name)).toEqual(['aa-null', 'known-bad', 'known-good-oracle-hint']);

    // Live Python cap_harbor.arms.parse parity check
    const pyBin = resolveHarborPython();
    const pyOut = execFileSync(
      pyBin,
      [
        '-c',
        [
          'import json, sys',
          'sys.path.insert(0, "evals/harbor")',
          'from cap_harbor import arms',
          'import harbor_job',
          'parsed = arms.parse(sys.argv[1], run_id="job-888", model="anthropic/test_cat.cap_gateway.coding_default", skills=[], mcp_servers=[], variant="", n_concurrent=2, variant_pattern=harbor_job.VARIANT)',
          'print(json.dumps([a.name for a in parsed]))',
        ].join('; '),
        JSON.stringify(preset4),
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' }
    );
    expect(JSON.parse(pyOut.trim())).toEqual(['current', 'aa-null', 'known-bad', 'known-good-oracle-hint']);

    // Broker accepts calibration_mode: true with closed calibration arms
    const h = createHarness();
    const prepOk = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        calibration_mode: true,
        arms: preset4,
        attempts: 2,
        n_concurrent: 2,
        reason: 'Step 8 non-circular calibration',
      },
    });
    expect(prepOk.status).toBe(200);
    const confOk = await h.callRoute('POST /api/cc/actions/confirm', { confirm_token: prepOk.body.confirm_token });
    expect(confOk.status).toBe(200);
    expect(h.runNowCalls).toHaveLength(1);

    // Mixing a study arm into calibration_mode: true MUST fail closed with 400
    const mixStudyArm = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        calibration_mode: true,
        arms: [...preset3, { name: 'candidate-study-arm', skills: 'my-skill/v1' }],
        attempts: 2,
        n_concurrent: 2,
      },
    });
    expect(mixStudyArm.status).toBe(400);

    // Missing known-bad in calibration_mode: true MUST fail closed with 400
    const missingBad = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        calibration_mode: true,
        arms: [{ name: 'aa-null', variant: 'cal:aa-null' }],
        attempts: 2,
        n_concurrent: 2,
      },
    });
    expect(missingBad.status).toBe(400);

    // aa-null overriding skills/model MUST fail closed with 400 (breaks A/A null property!)
    const dirtyAaNull = await h.callRoute('POST /api/cc/actions/prepare', {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        calibration_mode: true,
        arms: [
          { name: 'aa-null', variant: 'cal:aa-null', skills: 'sneaky/v1' },
          { name: 'known-bad', variant: 'cal:known-bad' },
        ],
        attempts: 2,
        n_concurrent: 2,
      },
    });
    expect(dirtyAaNull.status).toBe(400);
  }, 15_000);
});
