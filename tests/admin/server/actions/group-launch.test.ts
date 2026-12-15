import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { buildE6BannerState, computeMinAttemptsForSafe } from '@/lib/e6-banner';
import { buildMeasureProposeRequest } from '@/lib/measure-candidate';
import type { ConfirmActionResponse, EvalPreRegisteredClaim, PrepareActionResponse } from '@app/shared/action-types';
import { combineGroupVerdicts, type MeasurementGroupChildRow } from '@app/shared/measurement-group';
import type { ApiCall, SqlRunner } from '@app/server/install-record';
import { parseSuiteProfileYamlStrict } from '@app/server/tasks-staging';
import {
  ActionRefused,
  CLAIM_MISSING_MARGIN_NEXT_ACTION,
  SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION,
  assertPreRegisteredClaimProfile,
  buildGroupChildJobParameters,
  createActionBroker,
  hasValidSuiteMargin,
  resolveOwnWorkSuiteTaskCountObo,
} from '@app/server/actions/broker';
import { ActionConfirmStore } from '@app/server/actions/confirm';
import { registerActionRoutes } from '@app/server/actions/routes';

const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';

const BASE_ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://workspace.example.invalid',
  warehouse: 'wh-1',
  workspaceId: '7474655965767547',
};

const PRICED_YAML = [
  'claude-sonnet-5-5:',
  '  input: 4.2965',
  '  cache_read: 0.1190',
  '  output: 10.8822',
  '  kind: list',
  '  source: "Databricks list rate"',
].join('\n');

const APPLIED_CONFIG_JSON = JSON.stringify({
  default_agent: 'CODING_AGENT_CLAUDE_CODE',
  enabled_agents: [
    {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      config: {
        models: {
          model_services: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
        },
        default_models: { default_model: 'cap_cat.cap_gateway.coding_default' },
      },
    },
    {
      agent: 'CODING_AGENT_CODEX',
      config: {
        models: { model_services: ['cap_cat.cap_gateway.coding_codex'] },
        default_models: { default_model: 'cap_cat.cap_gateway.coding_codex' },
      },
    },
  ],
});

interface HarnessOpts {
  maxLaunchUsd?: string;
  dailyUsdCap?: string;
  dailySpentUsd?: number;
  activeRuns?: Array<Record<string, unknown>>;
  killedServices?: string[];
  missingModelServices?: string[];
  profiles?: Record<string, string>;
  suiteYamls?: Record<string, string>;
  runNowHandler?: (callIndex: number, body: Record<string, unknown>) => Promise<unknown>;
  cancelHandler?: (runId: string) => Promise<unknown>;
  pricesYaml?: string;
}

function makeGroupHarness(opts: HarnessOpts = {}) {
  const auditInserts: Array<{ sql: string; params: Record<string, string> }> = [];
  const runNowCalls: Array<Record<string, unknown>> = [];
  const cancelCalls: Array<Record<string, unknown>> = [];
  const profiles = opts.profiles ?? {};
  const suiteYamls = opts.suiteYamls ?? {};
  const missingModels = new Set(opts.missingModelServices ?? []);
  const killed = opts.killedServices ?? [];
  const installRecordB64 = Buffer.from(
    JSON.stringify({ release: 'a'.repeat(64), status: 'installed', inputs_digest: 'b'.repeat(64) }),
    'utf8'
  ).toString('base64');

  const oboApiCall: ApiCall = vi.fn<ApiCall>((method, apiPath, query) => {
    if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
      const p = String(query?.path ?? '');
      if (p.includes('install.json') || p.includes('install-record.json')) {
        return Promise.resolve({ content: installRecordB64 });
      }
      if (p.includes('prices.yaml')) {
        return Promise.resolve({ content: Buffer.from(opts.pricesYaml ?? PRICED_YAML, 'utf8').toString('base64') });
      }
      return Promise.reject(new Error(`404 NOT_FOUND: ${p}`));
    }
    return Promise.reject(new Error(`Unexpected oboApiCall ${method} ${apiPath}`));
  });

  const spApiCall: ApiCall = vi.fn<ApiCall>(async (method, apiPath, query, body) => {
    if (method === 'GET' && apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
      const fqn = apiPath.split('/').pop() ?? '';
      if (missingModels.has(fqn)) {
        throw new Error(`404 RESOURCE_DOES_NOT_EXIST: ${fqn}`);
      }
      const destName = fqn.includes('unpriced') ? 'models/unpriced-model-x' : 'models/claude-sonnet-5-5';
      return {
        name: fqn,
        config: {
          routing: {
            destinations: [{ name: destName }],
          },
        },
      };
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
      const name = String(query?.name ?? '');
      if (name === 'cap-harbor-regression') return { jobs: [{ job_id: 101, settings: { name } }] };
      if (name === 'cap-harbor-codex') return { jobs: [{ job_id: 202, settings: { name } }] };
      return { jobs: [] };
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/get') {
      const id = Number(query?.job_id);
      return {
        job_id: id,
        settings: {
          name: id === 202 ? 'cap-harbor-codex' : 'cap-harbor-regression',
          run_as: { service_principal_name: EVAL_APP_ID },
        },
      };
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/runs/list') {
      return { runs: opts.activeRuns ?? [] };
    }
    if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
      const rec = (body ?? {}) as Record<string, unknown>;
      runNowCalls.push(rec);
      const idx = runNowCalls.length - 1;
      if (opts.runNowHandler) {
        return await opts.runNowHandler(idx, rec);
      }
      return { run_id: 900 + idx };
    }
    if (method === 'POST' && apiPath === '/api/2.2/jobs/runs/cancel') {
      const rec = (body ?? {}) as Record<string, unknown>;
      cancelCalls.push(rec);
      if (opts.cancelHandler) {
        const rid = typeof rec.run_id === 'number' || typeof rec.run_id === 'string' ? String(rec.run_id) : '';
        return await opts.cancelHandler(rid);
      }
      return {};
    }
    throw new Error(`Unexpected spApiCall ${method} ${apiPath}`);
  });

  const oboRunSql: SqlRunner = vi.fn<SqlRunner>((sql, params = {}) => {
    if (sql.includes('SELECT current_user()')) return Promise.resolve([['approver@example.com']]);
    if (sql.includes('is_account_group_member')) return Promise.resolve([['true']]);
    if (sql.includes('coding-agent-config.json')) return Promise.resolve([[APPLIED_CONFIG_JSON]]);
    if (sql.includes('kill-switch.json')) {
      return Promise.resolve([[JSON.stringify({ killed_model_services: killed })]]);
    }
    if (sql.includes('prices.yaml')) {
      return Promise.resolve([[opts.pricesYaml ?? PRICED_YAML]]);
    }
    if (sql.includes('.profile.yaml')) {
      for (const [key, content] of Object.entries(profiles)) {
        if (sql.includes(key)) return Promise.resolve([[content]]);
      }
      return Promise.resolve([]);
    }
    if (sql.includes('.yaml')) {
      for (const [key, content] of Object.entries(suiteYamls)) {
        if (sql.includes(key)) return Promise.resolve([[content]]);
      }
      return Promise.resolve([]);
    }
    if (sql.includes('daily_spent_usd')) {
      const base = opts.dailySpentUsd ?? 0;
      return Promise.resolve([[String(base)]]);
    }
    if (sql.includes('INSERT INTO IDENTIFIER(:tbl)')) {
      auditInserts.push({ sql, params });
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  });

  const confirmStore = new ActionConfirmStore();
  const broker = createActionBroker({
    env: BASE_ENV,
    actionsEnv: () => ({
      allowEvalLaunchRaw: 'true',
      maxLaunchUsdRaw: opts.maxLaunchUsd ?? '50',
      dailyUsdCapRaw: opts.dailyUsdCap ?? '200',
    }),
    confirmStore,
    spApiCall,
    oboApiCall,
    repoRoot: null,
  });

  return { broker, confirmStore, spApiCall, oboApiCall, oboRunSql, auditInserts, runNowCalls, cancelCalls };
}

describe('E8-launch: Measure it first measurement-group broker', () => {
  it('enforces combined spend cap across all children and counts an unpriced child as maxLaunchUsd (never $0)', async () => {
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'envs/prod/suites/val.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
    });

    // envs/prod/suites/val.yaml is unshipped (cost unknown -> counted as $50 maxLaunchUsd) +
    // suites/smoke.yaml (priced ~$0.18) -> combined $50.18 > maxLaunchUsd ($50) -> 403.
    await expect(
      h.broker.prepareLaunchEval(h.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'envs/prod/suites/val.yaml',
          suites: [
            { suite: 'envs/prod/suites/val.yaml', role: 'value' },
            { suite: 'suites/smoke.yaml', role: 'guard' },
          ],
          pre_registered_claim: 'better',
          arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
          attempts: 1,
          n_concurrent: 2,
        },
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(h.runNowCalls).toHaveLength(0);

    // Single unpriced value suite counts as maxLaunchUsd ($50) against dailyUsdCap ($60) when $20 is already spent ($70 > $60 -> 403).
    const hDaily = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '60',
      dailySpentUsd: 20,
      profiles: {
        'envs/prod/suites/val.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
      },
    });
    await expect(
      hDaily.broker.prepareLaunchEval(hDaily.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'envs/prod/suites/val.yaml',
          suites: [{ suite: 'envs/prod/suites/val.yaml', role: 'value' }],
          pre_registered_claim: 'better',
          arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
          attempts: 1,
          n_concurrent: 2,
        },
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(hDaily.runNowCalls).toHaveLength(0);
  });

  it('enforces active runs + group children <= 3 limit (allows 1+2=3, refuses 2+2=4 with 409)', async () => {
    const profiles = {
      'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
      'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
    };
    const body = {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        suites: [
          { suite: 'suites/calibrated.yaml', role: 'value' },
          { suite: 'suites/smoke.yaml', role: 'guard' },
        ],
        pre_registered_claim: 'better',
        arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
        attempts: 1,
        n_concurrent: 2,
      },
    };

    const hOk = makeGroupHarness({ activeRuns: [{ run_id: 777 }], profiles });
    const prep = await hOk.broker.prepareLaunchEval(hOk.oboRunSql, body);
    expect(prep.confirm_token).toBeTruthy();

    const hBlocked = makeGroupHarness({ activeRuns: [{ run_id: 777 }, { run_id: 778 }], profiles });
    await expect(hBlocked.broker.prepareLaunchEval(hBlocked.oboRunSql, body)).rejects.toMatchObject({ status: 409 });
    expect(hBlocked.runNowCalls).toHaveLength(0);
  });

  it('issues ONE confirm_token for the group and sends exact per-child Job params without undeclared planned_power', async () => {
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': [
          'suite_role: value',
          'margin: 0.10',
          'margin_rationale: "10pt tolerance"',
          'power: 0.84',
          'false_approve_rate: 0.018',
          'false_block_rate: 0.052',
          'sample_manifest:',
          '  seed: "seed-42"',
          '  draw_count: 1',
        ].join('\n'),
        'suites/smoke.profile.yaml': [
          'suite_role: guard',
          'margin: 0.10',
          'guard_catch_15pt: 0.91',
          'guard_false_alarm_rate: 0.02',
        ].join('\n'),
      },
    });

    const prepared = await h.broker.prepareLaunchEval(h.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        suites: [
          { suite: 'suites/smoke.yaml', role: 'guard' },
          { suite: 'suites/calibrated.yaml', role: 'value' },
        ],
        pre_registered_claim: 'safe',
        arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
        attempts: 2,
        n_concurrent: 3,
      },
    });

    expect(prepared.card.measurement_group_roles).toBe('value,guard');
    expect(prepared.card.pre_registered_claim).toBe('safe');
    expect(prepared.card.suites?.map((s) => s.role)).toEqual(['value', 'guard']);
    expect(prepared.card.estimated_cost_usd).not.toBeNull();

    const confirmed = await h.broker.confirmLaunchEval(h.oboRunSql, {
      confirm_token: prepared.confirm_token,
    });

    // One token cannot be replayed.
    await expect(h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: prepared.confirm_token })).rejects.toThrow(
      ActionRefused
    );

    // One 'started' audit row before launch, one 'succeeded' after.
    expect(h.auditInserts.filter((r) => r.params.status === 'started')).toHaveLength(1);
    expect(h.auditInserts.filter((r) => r.params.status === 'succeeded')).toHaveLength(1);

    expect(confirmed.measurement_group).toBe(confirmed.action_id);
    expect(confirmed.measurement_group_roles).toBe('value,guard');
    expect(confirmed.partial_launch).toBe(false);
    expect(confirmed.child_runs).toHaveLength(2);
    expect(h.runNowCalls).toHaveLength(2);

    const p0 = h.runNowCalls[0].job_parameters as Record<string, string>;
    const p1 = h.runNowCalls[1].job_parameters as Record<string, string>;

    expect(p0).toEqual({
      suite: 'suites/calibrated.yaml',
      attempts: '2',
      n_concurrent: '3',
      arms: JSON.stringify([{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }]),
      measurement_group: confirmed.action_id,
      measurement_group_roles: 'value,guard',
      suite_role: 'value',
      launch_mode: 'measure_first',
      pre_registered_claim: 'safe',
      planned_power: '0.84',
      sample_seed: 'seed-42',
      sample_draws: '1',
      false_approve_rate: '0.018',
      false_block_rate: '0.052',
    });
    expect(p1).toEqual({
      suite: 'suites/smoke.yaml',
      attempts: '2',
      n_concurrent: '3',
      arms: JSON.stringify([{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }]),
      measurement_group: confirmed.action_id,
      measurement_group_roles: 'value,guard',
      suite_role: 'guard',
      launch_mode: 'measure_first',
      pre_registered_claim: 'safe',
      guard_false_alarm_rate: '0.02',
      guard_catch_15pt: '0.91',
    });
    // Guard child has no `power` in profile, so `planned_power` is omitted on child 1.
    expect('planned_power' in p1).toBe(false);
  });

  it('refuses role/profile mismatches at Prepare (400, zero run-now calls) and normalizes targeted === diagnostic', async () => {
    const h = makeGroupHarness({
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
        'suites/smoke.profile.yaml': 'suite_role: targeted\nmargin: 0.10\n',
      },
    });

    // Profile says guard, requested as value -> 400.
    await expect(
      h.broker.prepareLaunchEval(h.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          suites: [{ suite: 'suites/calibrated.yaml', role: 'value' }],
          pre_registered_claim: 'better',
          arms: [],
          attempts: 1,
          n_concurrent: 1,
        },
      })
    ).rejects.toMatchObject({ status: 400 });

    // Missing suite_role on value slot -> 400.
    const hNoRole = makeGroupHarness({
      profiles: { 'suites/calibrated.profile.yaml': 'margin: 0.10\n' },
    });
    await expect(
      hNoRole.broker.prepareLaunchEval(hNoRole.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          suites: [{ suite: 'suites/calibrated.yaml', role: 'value' }],
          pre_registered_claim: 'better',
          arms: [],
          attempts: 1,
          n_concurrent: 1,
        },
      })
    ).rejects.toMatchObject({ status: 400 });

    // Profile says `targeted` and requested as `diagnostic` -> ACCEPTED (targeted === diagnostic).
    const ok = await h.broker.prepareLaunchEval(h.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        suites: [{ suite: 'suites/smoke.yaml', role: 'diagnostic' }],
        pre_registered_claim: 'better',
        arms: [],
        attempts: 1,
        n_concurrent: 1,
      },
    });
    expect(ok.card.measurement_group_roles).toBe('diagnostic');
    expect(h.runNowCalls).toHaveLength(0);
  });

  it('launches a cap_harbor_codex measurement group with generic param builder (21:31Z parity contract)', async () => {
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\npower: 0.82\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\nguard_catch_15pt: 0.88\n',
      },
    });
    const prepared = await h.broker.prepareLaunchEval(h.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_codex',
        suite: 'suites/calibrated.yaml',
        suites: [
          { suite: 'suites/calibrated.yaml', role: 'value' },
          { suite: 'suites/smoke.yaml', role: 'guard' },
        ],
        pre_registered_claim: 'safe',
        reasoning_effort: 'high',
        arms: [],
        attempts: 1,
        n_concurrent: 2,
      },
    });
    expect(prepared.card.measurement_group_roles).toBe('value,guard');
    const confirmed = await h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: prepared.confirm_token });
    expect(confirmed.child_runs).toHaveLength(2);
    expect(h.runNowCalls).toHaveLength(2);
    const p0 = h.runNowCalls[0].job_parameters as Record<string, string>;
    expect(p0.reasoning_effort).toBe('high');
    expect(p0.measurement_group).toBe(confirmed.action_id);
    expect(p0.measurement_group_roles).toBe('value,guard');
    expect(p0.suite_role).toBe('value');
    expect(p0.launch_mode).toBe('measure_first');
    expect(p0.pre_registered_claim).toBe('safe');
    expect(p0.planned_power).toBe('0.82');

    // Generic builder produces valid params directly as well.
    const codexParams = buildGroupChildJobParameters(
      {
        job_key: 'cap_harbor_codex',
        suite: 'suites/smoke.yaml',
        arms: [],
        attempts: 2,
        n_concurrent: 2,
        reasoning_effort: 'high',
      },
      { suite: 'suites/smoke.yaml', role: 'guard' },
      undefined,
      { actionId: 'grp-1', roster: 'guard', claim: 'safe' }
    );
    expect(codexParams.reasoning_effort).toBe('high');
    expect(codexParams.measurement_group).toBe('grp-1');
    expect(codexParams.launch_mode).toBe('measure_first');
  });

  it('P2: prices own-work suites from applied inputs volume task count and names unknown children + fixes on cap refusal', async () => {
    // 1. Own-work suite exists in applied inputs volume with 4 tasks -> priced accurately (NOT counted as maxLaunchUsd!)
    const hOwnPriced = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'envs/prod/suites/val.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
      suiteYamls: {
        'envs/prod/suites/val.yaml': [
          'tasks:',
          '  - path: tasks/custom/t1',
          '  - path: tasks/custom/t2',
          '  - path: tasks/custom/t3',
          '  - path: tasks/custom/t4',
        ].join('\n'),
      },
    });
    const prepOwn = await hOwnPriced.broker.prepareLaunchEval(hOwnPriced.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'envs/prod/suites/val.yaml',
        suites: [
          { suite: 'envs/prod/suites/val.yaml', role: 'value' },
          { suite: 'suites/smoke.yaml', role: 'guard' },
        ],
        pre_registered_claim: 'better',
        arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
        attempts: 1,
        n_concurrent: 2,
      },
    });
    expect(prepOwn.card.estimated_cost_usd).not.toBeNull();
    expect(prepOwn.card.estimated_cost_usd!).toBeGreaterThan(0);
    expect(prepOwn.card.estimated_cost_usd!).toBeLessThan(5);

    // 2. Own-work suite missing from volume (unknown size) + smoke -> refusal names the unknown child + kit.yaml cap fix.
    const hUnknownSize = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'envs/prod/suites/val.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
    });
    let sizeErr: ActionRefused | null = null;
    try {
      await hUnknownSize.broker.prepareLaunchEval(hUnknownSize.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'envs/prod/suites/val.yaml',
          suites: [
            { suite: 'envs/prod/suites/val.yaml', role: 'value' },
            { suite: 'suites/smoke.yaml', role: 'guard' },
          ],
          pre_registered_claim: 'better',
          arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
          attempts: 1,
          n_concurrent: 2,
        },
      });
    } catch (e) {
      sizeErr = e as ActionRefused;
    }
    expect(sizeErr).toBeInstanceOf(ActionRefused);
    expect(sizeErr?.status).toBe(403);
    expect(sizeErr?.message).toContain('value (envs/prod/suites/val.yaml)');
    expect(sizeErr?.message).toContain('unknown task count');
    expect(sizeErr?.nextAction).toContain('Raise max_launch_usd / the daily cap in kit.yaml');

    // 3. Unpriced candidate model -> refusal names every child + unpriced model + "Add prices for ... to prices.yaml in a change set".
    const hUnpricedModel = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
    });
    let priceErr: ActionRefused | null = null;
    try {
      await hUnpricedModel.broker.prepareLaunchEval(hUnpricedModel.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          suites: [
            { suite: 'suites/calibrated.yaml', role: 'value' },
            { suite: 'suites/smoke.yaml', role: 'guard' },
          ],
          pre_registered_claim: 'better',
          arms: [{ name: 'cand-u', model: 'anthropic/cap_cat.cap_gateway.coding_unpriced' }],
          attempts: 1,
          n_concurrent: 2,
        },
      });
    } catch (e) {
      priceErr = e as ActionRefused;
    }
    expect(priceErr).toBeInstanceOf(ActionRefused);
    expect(priceErr?.status).toBe(403);
    expect(priceErr?.message).toContain('value (suites/calibrated.yaml)');
    expect(priceErr?.message).toContain('guard (suites/smoke.yaml)');
    expect(priceErr?.nextAction).toContain('Add prices for unpriced-model-x to prices.yaml in a change set');
  });

  it('runs every existing check (kill switch, drafted-only refusal, unlisted-candidate note) on group launches', async () => {
    const profiles = { 'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n' };
    const reqFor = (candModel: string) => ({
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/smoke.yaml',
        suites: [{ suite: 'suites/smoke.yaml', role: 'guard' }],
        pre_registered_claim: 'better',
        arms: [{ name: 'cand-m', model: candModel }],
        attempts: 1,
        n_concurrent: 1,
      },
    });

    // Killed model refused (400)
    const hKilled = makeGroupHarness({ profiles, killedServices: ['cap_cat.cap_gateway.coding_fast'] });
    await expect(
      hKilled.broker.prepareLaunchEval(hKilled.oboRunSql, reqFor('anthropic/cap_cat.cap_gateway.coding_fast'))
    ).rejects.toMatchObject({ status: 400 });

    // Drafted-only candidate model (404 from model-services) refused (400)
    const hDraft = makeGroupHarness({ profiles, missingModelServices: ['cap_cat.cap_gateway.coding_next'] });
    await expect(
      hDraft.broker.prepareLaunchEval(hDraft.oboRunSql, reqFor('anthropic/cap_cat.cap_gateway.coding_next'))
    ).rejects.toMatchObject({ status: 400 });

    // Applied unlisted candidate model allowed with trial-only note
    const hUnlisted = makeGroupHarness({ profiles });
    const prep = await hUnlisted.broker.prepareLaunchEval(
      hUnlisted.oboRunSql,
      reqFor('anthropic/cap_cat.cap_gateway.coding_unlisted')
    );
    expect(prep.card.trial_only_model_notes?.length).toBeGreaterThan(0);
    expect(prep.card.trial_only_model_notes?.[0]).toContain('coding_unlisted');
  });

  it('P1: cancels already-started children on partial launch failure, records audit + response, marks group Incomplete, and surfaces cancel failures', async () => {
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
        'envs/prod/suites/ablation.profile.yaml': 'suite_role: diagnostic\nmargin: 0.10\n',
      },
      suiteYamls: {
        'envs/prod/suites/ablation.yaml': 'tasks:\n  - path: tasks/custom/t1\n  - path: tasks/custom/t2\n',
      },
      runNowHandler: (idx) => {
        if (idx === 0) return Promise.resolve({ run_id: 901 });
        return Promise.reject(new Error('503 Jobs API temporary outage'));
      },
    });

    const prepared = await h.broker.prepareLaunchEval(h.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        suites: [
          { suite: 'suites/calibrated.yaml', role: 'value' },
          { suite: 'suites/smoke.yaml', role: 'guard' },
          { suite: 'envs/prod/suites/ablation.yaml', role: 'diagnostic' },
        ],
        pre_registered_claim: 'better',
        arms: [{ name: 'cand-fast', model: 'anthropic/cap_cat.cap_gateway.coding_fast' }],
        attempts: 1,
        n_concurrent: 2,
      },
    });

    const confirmed = await h.broker.confirmLaunchEval(h.oboRunSql, {
      confirm_token: prepared.confirm_token,
    });

    // Stopped immediately on child 2 failure: exactly 2 run-now calls (ZERO retries, child 3 NOT called!)
    // AND cancelled child 1 (run 901) via POST /api/2.2/jobs/runs/cancel!
    expect(h.runNowCalls).toHaveLength(2);
    expect(h.cancelCalls).toEqual([{ run_id: 901 }]);
    expect(confirmed.partial_launch).toBe(true);
    expect(confirmed.measurement_group).toBe(confirmed.action_id);
    expect(confirmed.measurement_group_roles).toBe('value,guard,diagnostic');
    expect(confirmed.child_runs).toHaveLength(1);
    expect(confirmed.child_runs?.[0]).toMatchObject({
      role: 'value',
      suite: 'suites/calibrated.yaml',
      run_id: '901',
    });
    expect(confirmed.failed_children).toHaveLength(1);
    expect(confirmed.failed_children?.[0]).toMatchObject({
      role: 'guard',
      suite: 'suites/smoke.yaml',
    });
    expect(confirmed.cancel_results).toEqual([
      { suite: 'suites/calibrated.yaml', role: 'value', run_id: '901', cancelled: true },
    ]);

    const failedAudit = h.auditInserts.find((r) => r.params.status === 'failed');
    expect(failedAudit?.params.error_code).toBe('PARTIAL_GROUP_LAUNCH');
    expect(failedAudit?.params.params_summary).toContain('partial_failed_role=guard');
    expect(failedAudit?.params.params_summary).toContain('partial_started_runs=901');
    expect(failedAudit?.params.params_summary).toContain('partial_cancelled_runs=901');
    expect(failedAudit?.params.params_summary).toContain('partial_cancel_failed=none');

    // Feed child 1's gate row + PARTIAL_GROUP_LAUNCH audit summary into combineGroupVerdicts:
    // Group card immediately shows Incomplete (never approves, never stays Waiting forever!).
    const child1Row: MeasurementGroupChildRow = {
      run_id: 'job-901',
      suite: 'suites/calibrated.yaml',
      suite_role: 'value',
      verdict: 'ok',
      card_verdict: 'better',
      measurement_group: confirmed.measurement_group ?? null,
      measurement_group_roles: confirmed.measurement_group_roles ?? null,
      launch_mode: 'measure_first',
      pre_registered_claim: 'better',
      card_cross_time_caveat: null,
      delta: 0.15,
      ci_low: 0.05,
      ci_high: 0.25,
      partial_launch_summary: failedAudit?.params.params_summary ?? null,
    };
    const combined = combineGroupVerdicts({
      groupId: confirmed.measurement_group ?? 'grp-partial',
      rows: [child1Row],
    });
    expect(combined.status).toBe('incomplete');
    expect(combined.canApprove).toBe(false);
    expect(combined.partialLaunchNotice).toBe('Group incomplete: guard failed to start; 901 cancelled.');

    // Now test cancel failure: surfaced in response, audit_warning, audit row, AND group card!
    const hCancelFail = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
      runNowHandler: (idx) => {
        if (idx === 0) return Promise.resolve({ run_id: 955 });
        return Promise.reject(new Error('503 guard failed'));
      },
      cancelHandler: () => Promise.reject(new Error('403 cancel permission denied')),
    });
    const prep2 = await hCancelFail.broker.prepareLaunchEval(hCancelFail.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        suites: [
          { suite: 'suites/calibrated.yaml', role: 'value' },
          { suite: 'suites/smoke.yaml', role: 'guard' },
        ],
        pre_registered_claim: 'better',
        arms: [],
        attempts: 1,
        n_concurrent: 2,
      },
    });
    const conf2 = await hCancelFail.broker.confirmLaunchEval(hCancelFail.oboRunSql, {
      confirm_token: prep2.confirm_token,
    });
    expect(conf2.cancel_results).toEqual([
      {
        suite: 'suites/calibrated.yaml',
        role: 'value',
        run_id: '955',
        cancelled: false,
        error: '403 cancel permission denied',
      },
    ]);
    expect(conf2.audit_warning).toContain('Cancel failed for started child run(s)');
    expect(conf2.audit_warning).toContain('955');
    const failAudit2 = hCancelFail.auditInserts.find((r) => r.params.status === 'failed');
    expect(failAudit2?.params.params_summary).toContain('partial_cancel_failed=955');
    const card2 = combineGroupVerdicts({
      groupId: conf2.measurement_group ?? 'grp-2',
      rows: [],
      partialLaunchSummary: failAudit2?.params.params_summary ?? null,
    });
    expect(card2.status).toBe('incomplete');
    expect(card2.canApprove).toBe(false);
    expect(card2.partialLaunchNotice).toContain('cancel failed for 955');
  });

  it('end-to-end field-name test through real Express /api/cc/actions/prepare and /api/cc/actions/confirm routes', async () => {
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      },
    });

    type RouteHandler = (req: Request, res: Response) => unknown;
    const routes = new Map<string, RouteHandler>();
    const rawApp: unknown = {
      get: (p: string, fn: RouteHandler) => {
        routes.set(`GET ${p}`, fn);
      },
      post: (p: string, fn: RouteHandler) => {
        routes.set(`POST ${p}`, fn);
      },
    };
    registerActionRoutes(rawApp as Application, async (_req, fn) => fn(), BASE_ENV, {
      confirmStore: h.confirmStore,
      spApiCall: h.spApiCall,
      oboApiCall: h.oboApiCall,
      oboRunSql: h.oboRunSql,
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      repoRoot: null,
    });

    const invoke = async (method: string, routePath: string, body: unknown) => {
      const handler = routes.get(`${method} ${routePath}`);
      if (!handler) throw new Error(`Route not found: ${method} ${routePath}`);
      let status = 200;
      let payload: unknown;
      const rawReq: unknown = {
        body,
        header: (k: string) => (k.toLowerCase() === 'x-cap-request' ? '1' : undefined),
        is: (t: string) => t === 'application/json',
      };
      const rawRes: unknown = {
        status(code: number) {
          status = code;
          return rawRes;
        },
        json(data: unknown) {
          payload = data;
          return rawRes;
        },
      };
      await handler(rawReq as Request, rawRes as Response);
      return { status, payload };
    };

    const clientBody = buildMeasureProposeRequest({
      target: {
        kind: 'model',
        name: 'coding_fast',
        candidateValue: 'cap_cat.cap_gateway.coding_fast',
        livePricingModel: 'claude-sonnet-5-5',
        currentLivePricingModel: 'claude-sonnet-5-5',
        declaredTaskCount: 1,
        declaredTasks: [],
      },
      jobKey: 'cap_harbor_regression',
      suite: 'suites/calibrated.yaml',
      suites: [
        { suite: 'suites/calibrated.yaml', role: 'value' },
        { suite: 'suites/smoke.yaml', role: 'guard' },
      ],
      preRegisteredClaim: 'better',
      attempts: 1,
      nConcurrent: 2,
      currentModel: 'cap_cat.cap_gateway.coding_default',
    });

    const prepRes = await invoke('POST', '/api/cc/actions/prepare', clientBody);
    expect(prepRes.status).toBe(200);
    const prepared = prepRes.payload as PrepareActionResponse;
    expect(prepared.card.measurement_group_roles).toBe('value,guard');
    expect(prepared.card.pre_registered_claim).toBe('better');
    expect(prepared.card.suites?.map((s) => `${s.role}:${s.suite}`)).toEqual([
      'value:suites/calibrated.yaml',
      'guard:suites/smoke.yaml',
    ]);

    const confRes = await invoke('POST', '/api/cc/actions/confirm', {
      confirm_token: prepared.confirm_token,
    });
    expect(confRes.status).toBe(200);
    const confirmed = confRes.payload as ConfirmActionResponse;
    expect(confirmed.child_runs).toHaveLength(2);
    expect(confirmed.measurement_group_roles).toBe('value,guard');
    expect(confirmed.partial_launch).toBe(false);
  });

  it('22:09Z defence in depth: SAFE_TARGET_RE refuses unsafe env.target before any read_files SQL runs for own-work suites', async () => {
    const sqlCalls: string[] = [];
    const oboRunSql: SqlRunner = vi.fn<SqlRunner>((sql) => {
      sqlCalls.push(sql);
      return Promise.resolve([]);
    });
    const spApiCall: ApiCall = vi.fn<ApiCall>(() =>
      Promise.resolve({
        content: Buffer.from(
          JSON.stringify({
            inputs_digest: 'a'.repeat(64),
          })
        ).toString('base64'),
      })
    );

    // 1. Direct own-work suite reader returns null without issuing ANY read_files SQL when target fails SAFE_TARGET_RE.
    const count = await resolveOwnWorkSuiteTaskCountObo({
      suite: 'envs/prod/suites/my_value.yaml',
      env: { ...BASE_ENV, target: "prod' OR '1'='1" },
      oboRunSql,
      oboApiCall: spApiCall,
      inputsRootCache: { loaded: false, value: null },
    });
    expect(count).toBeNull();
    expect(sqlCalls).toEqual([]);
    expect(spApiCall).not.toHaveBeenCalled();

    // 2. End-to-end prepareLaunchEval refuses invalid env.target (400) before any read_files SQL runs.
    const h = makeGroupHarness({ maxLaunchUsd: '50', dailyUsdCap: '200' });
    const endToEndSqlCalls: string[] = [];
    const trackedOboRunSql: SqlRunner = vi.fn<SqlRunner>((sql, params) => {
      endToEndSqlCalls.push(sql);
      return h.oboRunSql(sql, params);
    });
    const badBroker = createActionBroker({
      env: { ...BASE_ENV, target: '../escape' },
      confirmStore: h.confirmStore,
      spApiCall: h.spApiCall,
      oboApiCall: h.oboApiCall,
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      repoRoot: null,
    });
    await expect(
      badBroker.prepareLaunchEval(trackedOboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'envs/prod/suites/my_value.yaml',
          arms: [],
          attempts: 1,
          n_concurrent: 2,
        },
      })
    ).rejects.toThrow(ActionRefused);
    expect(endToEndSqlCalls.some((s) => s.includes('read_files'))).toBe(false);
  });
});

describe('B1 server-side Safe claim margin_rationale guard (prepare AND confirm)', () => {
  const INVALID_RATIONALE_CASES: ReadonlyArray<{ label: string; profileYaml: string | null }> = [
    { label: 'blank double-quoted string', profileYaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: ""\n' },
    { label: 'blank single-quoted string', profileYaml: "suite_role: value\nmargin: 0.10\nmargin_rationale: ''\n" },
    { label: 'whitespace-only spaces', profileYaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: "   "\n' },
    {
      label: 'whitespace-only tabs and spaces',
      profileYaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: " \\t  "\n',
    },
    { label: 'missing key', profileYaml: 'suite_role: value\nmargin: 0.10\n' },
    { label: 'explicit null', profileYaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: null\n' },
    { label: 'empty scalar', profileYaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale:\n' },
  ];

  it.each(INVALID_RATIONALE_CASES)(
    'refuses Safe group launch at prepare with plain-English reason when rationale is $label',
    async ({ profileYaml }) => {
      const profiles: Record<string, string> = {
        // Even if the guard suite has a rationale, the value suite missing one must still be refused.
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\nmargin_rationale: "guard note"\n',
      };
      if (profileYaml !== null) {
        profiles['suites/calibrated.profile.yaml'] = profileYaml;
      }
      const h = makeGroupHarness({ maxLaunchUsd: '50', dailyUsdCap: '200', profiles });

      let caught: ActionRefused | null = null;
      try {
        await h.broker.prepareLaunchEval(h.oboRunSql, {
          action_name: 'launch_eval_run',
          params: {
            job_key: 'cap_harbor_regression',
            suite: 'suites/calibrated.yaml',
            suites: [
              { suite: 'suites/calibrated.yaml', role: 'value' },
              { suite: 'suites/smoke.yaml', role: 'guard' },
            ],
            pre_registered_claim: 'safe',
            arms: [],
            attempts: 1,
            n_concurrent: 2,
          },
        });
      } catch (e) {
        caught = e as ActionRefused;
      }

      expect(caught).toBeInstanceOf(ActionRefused);
      expect(caught?.status).toBe(400);
      expect(caught?.message).toContain('Safe claim refused');
      expect(caught?.message).toContain('suites/calibrated.yaml');
      expect(caught?.message).toContain('margin_rationale');
      expect(caught?.nextAction).toBe(SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION);
      expect(h.runNowCalls).toHaveLength(0);
      expect(h.auditInserts).toHaveLength(0);

      // Better claim remains allowed without margin_rationale.
      const betterPrep = await h.broker.prepareLaunchEval(h.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          suites: [
            { suite: 'suites/calibrated.yaml', role: 'value' },
            { suite: 'suites/smoke.yaml', role: 'guard' },
          ],
          pre_registered_claim: 'better',
          arms: [],
          attempts: 1,
          n_concurrent: 2,
        },
      });
      expect(betterPrep.card.pre_registered_claim).toBe('better');
    }
  );

  it.each(INVALID_RATIONALE_CASES)(
    'refuses Safe group launch at confirm (TOCTOU profile edit) when rationale becomes $label',
    async ({ profileYaml }) => {
      const profiles: Record<string, string> = {
        'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt tolerance"\n',
        'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
      };
      const h = makeGroupHarness({ maxLaunchUsd: '50', dailyUsdCap: '200', profiles });

      // Prepare succeeds while rationale is valid.
      const prepared = await h.broker.prepareLaunchEval(h.oboRunSql, {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          suites: [
            { suite: 'suites/calibrated.yaml', role: 'value' },
            { suite: 'suites/smoke.yaml', role: 'guard' },
          ],
          pre_registered_claim: 'safe',
          arms: [],
          attempts: 1,
          n_concurrent: 2,
        },
      });

      // Mutate the live profile before confirm (blank / whitespace / missing rationale).
      if (profileYaml === null) {
        delete profiles['suites/calibrated.profile.yaml'];
      } else {
        profiles['suites/calibrated.profile.yaml'] = profileYaml;
      }

      let caught: ActionRefused | null = null;
      try {
        await h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: prepared.confirm_token });
      } catch (e) {
        caught = e as ActionRefused;
      }

      expect(caught).toBeInstanceOf(ActionRefused);
      expect(caught?.status).toBe(400);
      expect(caught?.message).toContain('Safe claim refused');
      expect(caught?.message).toContain('suites/calibrated.yaml');
      expect(caught?.message).toContain('margin_rationale');
      expect(caught?.nextAction).toBe(SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION);
      // Zero audit rows and zero job launches on confirm refusal.
      expect(h.auditInserts).toHaveLength(0);
      expect(h.runNowCalls).toHaveLength(0);
    }
  );

  it('refuses Safe single-suite launches at both prepare and confirm when profile or rationale is missing, blank, or whitespace-only, and passes with a valid rationale', async () => {
    const singleInvalidCases = [
      {
        label: 'missing profile file',
        yaml: null,
        expectedSubstr: 'no valid margin',
        expectedNextAction: CLAIM_MISSING_MARGIN_NEXT_ACTION,
      },
      {
        label: 'missing margin_rationale',
        yaml: 'margin: 0.10\n',
        expectedSubstr: 'margin_rationale',
        expectedNextAction: SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION,
      },
      {
        label: 'blank margin_rationale',
        yaml: 'margin: 0.10\nmargin_rationale: ""\n',
        expectedSubstr: 'margin_rationale',
        expectedNextAction: SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION,
      },
      {
        label: 'whitespace-only margin_rationale',
        yaml: 'margin: 0.10\nmargin_rationale: "   "\n',
        expectedSubstr: 'margin_rationale',
        expectedNextAction: SAFE_CLAIM_MISSING_RATIONALE_NEXT_ACTION,
      },
    ];

    for (const c of singleInvalidCases) {
      const profiles: Record<string, string> = {};
      if (c.yaml !== null) profiles['suites/calibrated.profile.yaml'] = c.yaml;
      const h = makeGroupHarness({ maxLaunchUsd: '50', dailyUsdCap: '200', profiles });

      // 1. Refused at prepare.
      let prepErr: ActionRefused | null = null;
      try {
        await h.broker.prepareLaunchEval(h.oboRunSql, {
          action_name: 'launch_eval_run',
          params: {
            job_key: 'cap_harbor_regression',
            suite: 'suites/calibrated.yaml',
            pre_registered_claim: 'safe',
            arms: [],
            attempts: 1,
            n_concurrent: 2,
          },
        });
      } catch (e) {
        prepErr = e as ActionRefused;
      }
      expect(prepErr).toBeInstanceOf(ActionRefused);
      expect(prepErr?.status).toBe(400);
      expect(prepErr?.message).toContain('Safe claim refused');
      expect(prepErr?.message).toContain(c.expectedSubstr);
      expect(prepErr?.nextAction).toBe(c.expectedNextAction);

      // 2. Refused at confirm even if a signed token reaches confirm directly.
      const directToken = h.confirmStore.sign({
        clicked_by: 'approver@example.com',
        action_name: 'launch_eval_run',
        job_key: 'cap_harbor_regression',
        target_resource: 'cap_harbor_regression:101',
        job_id: '101',
        params_sha256: 'c'.repeat(64),
        params_summary: 'job=cap_harbor_regression suite=suites/calibrated.yaml claim=safe',
        estimated_cost_usd: 1.5,
        validated_params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/calibrated.yaml',
          pre_registered_claim: 'safe',
          arms: [],
          attempts: 1,
          n_concurrent: 2,
        },
      });
      let confErr: ActionRefused | null = null;
      try {
        await h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: directToken.confirmToken });
      } catch (e) {
        confErr = e as ActionRefused;
      }
      expect(confErr).toBeInstanceOf(ActionRefused);
      expect(confErr?.status).toBe(400);
      expect(confErr?.message).toContain('Safe claim refused');
      expect(confErr?.message).toContain(c.expectedSubstr);
      expect(confErr?.nextAction).toBe(c.expectedNextAction);
      expect(h.auditInserts).toHaveLength(0);
      expect(h.runNowCalls).toHaveLength(0);
    }

    // Valid rationale passes both prepare and confirm for single-suite Safe launch.
    const hValid = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'suites/calibrated.profile.yaml': 'margin: 0.10\nmargin_rationale: "Acceptable 10pt cost/latency trade-off"\n',
      },
    });
    const prepValid = await hValid.broker.prepareLaunchEval(hValid.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        pre_registered_claim: 'safe',
        arms: [],
        attempts: 1,
        n_concurrent: 2,
      },
    });
    expect(prepValid.card.pre_registered_claim).toBe('safe');
    const confValid = await hValid.broker.confirmLaunchEval(hValid.oboRunSql, {
      confirm_token: prepValid.confirm_token,
    });
    expect(confValid.run_id).toBe('900');
    expect(hValid.runNowCalls).toHaveLength(1);
  });

  it('keeps the n * k = N_min boundary unchanged (valid rationale passes at n * k === N_min and N_min - 1 warns only)', async () => {
    // 1. Exact banner boundary unchanged: margin=0.10 -> N_min=36 (9*4=36 no warn; 7*5=35 warns).
    expect(computeMinAttemptsForSafe(0.1)).toBe(36);
    expect(computeMinAttemptsForSafe(0.05)).toBe(72);

    const profileObj = {
      suite_role: 'value' as const,
      raw_suite_role: 'value',
      margin: 0.1,
      margin_rationale: '10pt acceptable drop for lower-cost model',
      power: 0.84,
      target_gain: 0.1,
      pre_registration_digest: null,
      anchors: [],
      sample_manifest: { seed: 'seed-1', draw_count: 1, selection_rule: 'rank-order' },
      guard_catch_15pt: null,
      false_approve_rate: null,
      false_block_rate: null,
      guard_false_alarm_rate: null,
    };
    const atBoundary = buildE6BannerState({ profile: profileObj, taskCount: 9, attempts: 4, claim: 'safe' });
    expect(atBoundary.nMinForSafe).toBe(36);
    expect(atBoundary.totalAttempts).toBe(36);
    expect(atBoundary.disableSafeClaim).toBe(false);
    expect(atBoundary.warnings.map((w) => w.id)).not.toContain('attempts_below_n_min');

    const belowBoundary = buildE6BannerState({ profile: profileObj, taskCount: 7, attempts: 5, claim: 'safe' });
    expect(belowBoundary.totalAttempts).toBe(35);
    expect(belowBoundary.disableSafeClaim).toBe(false);
    expect(belowBoundary.warnings.map((w) => w.id)).toContain('attempts_below_n_min');

    // 2. Broker accepts Safe prepare + confirm at n * k === N_min (9 tasks * 4 attempts = 36 at margin=0.10)
    //    when margin_rationale is non-empty.
    const nineTasksYaml = ['tasks:', ...Array.from({ length: 9 }, (_, i) => `  - path: tasks/custom/t${i + 1}`)].join(
      '\n'
    );
    const h = makeGroupHarness({
      maxLaunchUsd: '50',
      dailyUsdCap: '200',
      profiles: {
        'envs/prod/suites/val9.profile.yaml':
          'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt acceptable drop"\n',
      },
      suiteYamls: {
        'envs/prod/suites/val9.yaml': nineTasksYaml,
      },
    });
    const prep = await h.broker.prepareLaunchEval(h.oboRunSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'envs/prod/suites/val9.yaml',
        suites: [{ suite: 'envs/prod/suites/val9.yaml', role: 'value' }],
        pre_registered_claim: 'safe',
        arms: [],
        attempts: 4,
        n_concurrent: 2,
      },
    });
    expect(prep.card.pre_registered_claim).toBe('safe');
    const conf = await h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: prep.confirm_token });
    expect(conf.child_runs).toHaveLength(1);
    expect(h.runNowCalls).toHaveLength(1);
  });

  const INVALID_MARGIN_CASES: ReadonlyArray<{ label: string; profileYaml: string }> = [
    { label: 'missing margin key', profileYaml: 'suite_role: value\nmargin_rationale: "10pt"\n' },
    { label: 'null margin', profileYaml: 'suite_role: value\nmargin: null\nmargin_rationale: "10pt"\n' },
    { label: 'margin = 0', profileYaml: 'suite_role: value\nmargin: 0\nmargin_rationale: "10pt"\n' },
    { label: 'negative margin', profileYaml: 'suite_role: value\nmargin: -0.05\nmargin_rationale: "10pt"\n' },
    { label: 'margin = 1', profileYaml: 'suite_role: value\nmargin: 1\nmargin_rationale: "10pt"\n' },
    { label: 'margin > 1', profileYaml: 'suite_role: value\nmargin: 1.25\nmargin_rationale: "10pt"\n' },
    { label: 'non-numeric margin', profileYaml: 'suite_role: value\nmargin: "abc"\nmargin_rationale: "10pt"\n' },
  ];

  it.each(INVALID_MARGIN_CASES)(
    'refuses BOTH Better and Safe group claims at prepare and confirm (TOCTOU + direct token) when margin is $label',
    async ({ profileYaml }) => {
      for (const claim of ['better', 'safe'] as const) {
        // 1. Prepare refusal (even when guard suite has a valid margin).
        const hPrep = makeGroupHarness({
          maxLaunchUsd: '50',
          dailyUsdCap: '200',
          profiles: {
            'suites/calibrated.profile.yaml': profileYaml,
            'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
          },
        });
        let prepErr: ActionRefused | null = null;
        try {
          await hPrep.broker.prepareLaunchEval(hPrep.oboRunSql, {
            action_name: 'launch_eval_run',
            params: {
              job_key: 'cap_harbor_regression',
              suite: 'suites/calibrated.yaml',
              suites: [
                { suite: 'suites/calibrated.yaml', role: 'value' },
                { suite: 'suites/smoke.yaml', role: 'guard' },
              ],
              pre_registered_claim: claim,
              arms: [],
              attempts: 1,
              n_concurrent: 2,
            },
          });
        } catch (e) {
          prepErr = e as ActionRefused;
        }
        expect(prepErr).toBeInstanceOf(ActionRefused);
        expect(prepErr?.status).toBe(400);
        expect(prepErr?.message).toContain(claim === 'safe' ? 'Safe claim refused' : 'Better claim refused');
        expect(prepErr?.message).toContain('no valid margin');
        expect(prepErr?.nextAction).toBe(CLAIM_MISSING_MARGIN_NEXT_ACTION);
        expect(hPrep.auditInserts).toHaveLength(0);
        expect(hPrep.runNowCalls).toHaveLength(0);

        // 2. Confirm refusal after TOCTOU profile edit between prepare and confirm.
        const toctouProfiles: Record<string, string> = {
          'suites/calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt tolerance"\n',
          'suites/smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\n',
        };
        const hConf = makeGroupHarness({ maxLaunchUsd: '50', dailyUsdCap: '200', profiles: toctouProfiles });
        const prepared = await hConf.broker.prepareLaunchEval(hConf.oboRunSql, {
          action_name: 'launch_eval_run',
          params: {
            job_key: 'cap_harbor_regression',
            suite: 'suites/calibrated.yaml',
            suites: [
              { suite: 'suites/calibrated.yaml', role: 'value' },
              { suite: 'suites/smoke.yaml', role: 'guard' },
            ],
            pre_registered_claim: claim,
            arms: [],
            attempts: 1,
            n_concurrent: 2,
          },
        });
        toctouProfiles['suites/calibrated.profile.yaml'] = profileYaml;
        let confErr: ActionRefused | null = null;
        try {
          await hConf.broker.confirmLaunchEval(hConf.oboRunSql, { confirm_token: prepared.confirm_token });
        } catch (e) {
          confErr = e as ActionRefused;
        }
        expect(confErr).toBeInstanceOf(ActionRefused);
        expect(confErr?.status).toBe(400);
        expect(confErr?.message).toContain('no valid margin');
        expect(confErr?.nextAction).toBe(CLAIM_MISSING_MARGIN_NEXT_ACTION);
        expect(hConf.auditInserts).toHaveLength(0);
        expect(hConf.runNowCalls).toHaveLength(0);

        // 3. Direct-token confirm refusal for single-suite launch with no valid margin.
        const hSingle = makeGroupHarness({
          maxLaunchUsd: '50',
          dailyUsdCap: '200',
          profiles: { 'suites/calibrated.profile.yaml': profileYaml },
        });
        const directToken = hSingle.confirmStore.sign({
          clicked_by: 'approver@example.com',
          action_name: 'launch_eval_run',
          job_key: 'cap_harbor_regression',
          target_resource: 'cap_harbor_regression:101',
          job_id: '101',
          params_sha256: 'd'.repeat(64),
          params_summary: `job=cap_harbor_regression suite=suites/calibrated.yaml claim=${claim}`,
          estimated_cost_usd: 1.5,
          validated_params: {
            job_key: 'cap_harbor_regression',
            suite: 'suites/calibrated.yaml',
            pre_registered_claim: claim,
            arms: [],
            attempts: 1,
            n_concurrent: 2,
          },
        });
        let directErr: ActionRefused | null = null;
        try {
          await hSingle.broker.confirmLaunchEval(hSingle.oboRunSql, { confirm_token: directToken.confirmToken });
        } catch (e) {
          directErr = e as ActionRefused;
        }
        expect(directErr).toBeInstanceOf(ActionRefused);
        expect(directErr?.status).toBe(400);
        expect(directErr?.message).toContain('no valid margin');
        expect(hSingle.auditInserts).toHaveLength(0);
        expect(hSingle.runNowCalls).toHaveLength(0);
      }
    }
  );

  it('client e6-banner.ts and server broker.ts claim-eligibility parity across identical profiles and both claims', async () => {
    expect(hasValidSuiteMargin(0.1)).toBe(true);
    expect(hasValidSuiteMargin(0)).toBe(false);
    expect(hasValidSuiteMargin(1)).toBe(false);
    expect(hasValidSuiteMargin(-0.01)).toBe(false);
    expect(hasValidSuiteMargin(Number.NaN)).toBe(false);
    expect(hasValidSuiteMargin(Number.POSITIVE_INFINITY)).toBe(false);
    expect(hasValidSuiteMargin(null)).toBe(false);

    const PARITY_PROFILES: ReadonlyArray<{ label: string; yaml: string }> = [
      {
        label: 'valid margin + rationale',
        yaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt tolerance"\n',
      },
      {
        label: 'valid 0.05 margin + rationale',
        yaml: 'suite_role: value\nmargin: 0.05\nmargin_rationale: "5pt strict tolerance"\n',
      },
      { label: 'valid margin + missing rationale', yaml: 'suite_role: value\nmargin: 0.10\n' },
      { label: 'valid margin + blank rationale', yaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: ""\n' },
      {
        label: 'valid margin + whitespace rationale',
        yaml: 'suite_role: value\nmargin: 0.10\nmargin_rationale: "   "\n',
      },
      { label: 'missing margin + valid rationale', yaml: 'suite_role: value\nmargin_rationale: "10pt tolerance"\n' },
      { label: 'missing margin + missing rationale', yaml: 'suite_role: value\n' },
      { label: 'margin 0 + valid rationale', yaml: 'suite_role: value\nmargin: 0\nmargin_rationale: "10pt"\n' },
      { label: 'margin -0.1 + valid rationale', yaml: 'suite_role: value\nmargin: -0.1\nmargin_rationale: "10pt"\n' },
      { label: 'margin 1 + valid rationale', yaml: 'suite_role: value\nmargin: 1\nmargin_rationale: "10pt"\n' },
      { label: 'margin 1.5 + valid rationale', yaml: 'suite_role: value\nmargin: 1.5\nmargin_rationale: "10pt"\n' },
    ];

    const claims: ReadonlyArray<EvalPreRegisteredClaim> = ['better', 'safe'];
    for (const entry of PARITY_PROFILES) {
      const parsedProfile = parseSuiteProfileYamlStrict(entry.yaml);
      for (const claim of claims) {
        // Client rule (`e6-banner.ts`):
        const banner = buildE6BannerState({
          profile: parsedProfile,
          taskCount: 20,
          attempts: 5,
          claim,
        });
        const clientAllows = claim === 'safe' ? !banner.disableClaim && !banner.disableSafeClaim : !banner.disableClaim;

        // Server pure rule (`assertPreRegisteredClaimProfile`):
        let helperAllows = true;
        try {
          assertPreRegisteredClaimProfile('suites/calibrated.yaml', claim, parsedProfile);
        } catch (e) {
          expect(e).toBeInstanceOf(ActionRefused);
          helperAllows = false;
        }
        expect(helperAllows, `${entry.label} [${claim}] helper parity`).toBe(clientAllows);

        // Server end-to-end prepare + direct-token confirm:
        const h = makeGroupHarness({
          maxLaunchUsd: '50',
          dailyUsdCap: '200',
          profiles: { 'suites/calibrated.profile.yaml': entry.yaml },
        });
        let prepareAllows = true;
        try {
          await h.broker.prepareLaunchEval(h.oboRunSql, {
            action_name: 'launch_eval_run',
            params: {
              job_key: 'cap_harbor_regression',
              suite: 'suites/calibrated.yaml',
              suites: [{ suite: 'suites/calibrated.yaml', role: 'value' }],
              pre_registered_claim: claim,
              arms: [],
              attempts: 1,
              n_concurrent: 2,
            },
          });
        } catch (e) {
          expect(e).toBeInstanceOf(ActionRefused);
          prepareAllows = false;
        }
        expect(prepareAllows, `${entry.label} [${claim}] prepare parity`).toBe(clientAllows);

        const directToken = h.confirmStore.sign({
          clicked_by: 'approver@example.com',
          action_name: 'launch_eval_run',
          job_key: 'cap_harbor_regression',
          target_resource: 'cap_harbor_regression:101',
          job_id: '101',
          params_sha256: 'e'.repeat(64),
          params_summary: `job=cap_harbor_regression suites=value:suites/calibrated.yaml claim=${claim}`,
          estimated_cost_usd: 1.5,
          validated_params: {
            job_key: 'cap_harbor_regression',
            suite: 'suites/calibrated.yaml',
            suites: [{ suite: 'suites/calibrated.yaml', role: 'value' }],
            pre_registered_claim: claim,
            arms: [],
            attempts: 1,
            n_concurrent: 2,
          },
        });
        let confirmAllows = true;
        try {
          await h.broker.confirmLaunchEval(h.oboRunSql, { confirm_token: directToken.confirmToken });
        } catch (e) {
          expect(e).toBeInstanceOf(ActionRefused);
          confirmAllows = false;
        }
        expect(confirmAllows, `${entry.label} [${claim}] confirm parity`).toBe(clientAllows);
        if (!clientAllows) {
          expect(h.auditInserts).toHaveLength(0);
          expect(h.runNowCalls).toHaveLength(0);
        }
      }
    }
  });
});
