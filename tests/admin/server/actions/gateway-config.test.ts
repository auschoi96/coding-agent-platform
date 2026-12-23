import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { verifyGatewayDeployment, verifyGatewayLaunch } from '@app/server/actions/gateway-config';
import { kitEnv } from '@app/server/kit';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const claude = 'kit.cap_gateway.coding_default';
const codex = 'kit.cap_gateway.coding_codex';
const astra = 'kit.cap_gateway.coding_astra';
const other = 'kit.cap_gateway.coding_fast';
const drift = { status: 409, code: 'GATEWAY_CONFIG_DRIFT' };

function fixture(service = claude, defaults: unknown = { default_model: service }, offered = [service]) {
  const harness = service === claude ? 'CODING_AGENT_CLAUDE_CODE' : 'CODING_AGENT_CODEX';
  const config = { models: { model_services: offered }, default_models: defaults };
  const live = { enabled_agents: [{ agent: harness, config }] };
  const text = JSON.stringify(live);
  const suite = 'envs/dev/suites/example.yaml';
  const manifest = `100644 ${hash(text)} config/dev/coding-agent-config.json\n100644 ${hash('suite')} evals/harbor/${suite}\n`;
  const reviewed = hash(manifest);
  const release = 'e'.repeat(64);
  const record = { environment: 'dev', status: 'finished', release, inputs_digest: reviewed };
  const sql: SqlRunner = (statement) =>
    Promise.resolve([[statement.includes('/INPUTS') ? manifest : statement.includes(suite) ? 'suite' : text]]);
  const obo: ApiCall = (_, path) =>
    Promise.resolve(
      path.endsWith('/export')
        ? { content: Buffer.from(JSON.stringify(record)).toString('base64') }
        : { coding_agent_configs: [live] }
    );
  const model = (service === claude ? 'anthropic/' : 'openai/') + service;
  const args = ['--model', '{{job.parameters.model}}'];
  const settings = {
    parameters: [{ name: 'model', default: model }],
    tasks: [{ task_key: 'harbor', python_wheel_task: { parameters: args } }],
  };
  const reads: string[] = [];
  const sp: ApiCall = (method, path, query) => {
    if (method !== 'GET') throw new Error('Unexpected write');
    if (path.endsWith('/jobs/get') && query?.job_id === '42') {
      reads.push(query.job_id);
      return Promise.resolve({ job_id: 42, settings });
    }
    if (path.endsWith('/jobs/list'))
      return Promise.resolve({
        jobs: [{ job_id: 7, settings: { name: 'cap-deploy-dev', tags: { cap_kit: 'bootstrap', cap_env: 'dev' } } }],
      });
    if (path.endsWith('/jobs/get') && query?.job_id === '7')
      return Promise.resolve({
        job_id: 7,
        settings: {
          name: 'cap-deploy-dev',
          tasks: [{ python_wheel_task: { parameters: ['--release', release, '--env', 'dev'] } }],
        },
      });
    if (path.endsWith('/runs/list')) return Promise.resolve({ runs: [] });
    throw new Error('Unexpected read');
  };
  const checks = {
    env: kitEnv({ CAP_CATALOG: 'kit', CAP_KIT_FOLDER: '/kit' }),
    obo,
    sp,
    sql,
    harness,
    reviewed,
    suite,
    studioJobId: '42',
    isShippedSuite: () => Promise.resolve(false),
  };
  return { checks, reads, settings, args };
}

function astraFixture(defaultModel = astra, offered = [codex, astra]) {
  const runner = fixture(codex, { default_model: defaultModel }, offered);
  runner.settings.parameters.push({ name: 'reasoning_effort', default: 'medium' });
  runner.args.push('--agent-kwarg', 'reasoning_effort={{job.parameters.reasoning_effort}}');
  return runner;
}

describe('Guided suite runner model', () => {
  it('accepts the shipped Codex Harbor arguments including the separate agent and policy tier', async () => {
    const { checks, settings } = astraFixture();
    const template = readFileSync('../../evals/resources/jobs.yml', 'utf8').replace(/\$\{var\.catalog\}/g, 'kit');
    const bundle = parse(template) as {
      resources: { jobs: { cap_harbor_codex: typeof settings } };
    };
    settings.parameters = bundle.resources.jobs.cap_harbor_codex.parameters;
    settings.tasks = bundle.resources.jobs.cap_harbor_codex.tasks;
    expect((await verifyGatewayLaunch(checks)).runnerOverride).toEqual({
      model: 'openai/' + astra,
      reasoning_effort: 'high',
    });
  });

  it.each(['--mo', '--mod', '--mode'])('rejects %s as a second model on every guided runner', async (flag) => {
    for (const make of [() => fixture(claude), () => fixture(codex), () => astraFixture()]) {
      for (const override of [[flag, 'openai/' + other], [flag + '=openai/' + other]]) {
        const { checks, args } = make();
        args.push(...override);
        await expect(verifyGatewayLaunch(checks)).rejects.toMatchObject(drift);
      }
    }
  });

  it('derives Astra at high effort only for the verified guided Codex default', async () => {
    const { checks, reads } = astraFixture();
    const expected = { model: 'openai/' + astra, reasoning_effort: 'high' };
    const review = await verifyGatewayLaunch(checks);
    expect(review.runnerOverride).toEqual(expected);
    const confirmed = await verifyGatewayLaunch(checks, review.binding);
    expect(confirmed.runnerOverride).toEqual(expected);
    expect(await verifyGatewayDeployment(checks, confirmed.binding, confirmed.configHash)).toEqual(expected);
    expect((await verifyGatewayLaunch({ ...checks, studioJobId: undefined })).runnerOverride).toBeUndefined();
    expect(reads).toEqual(['42', '42', '42']);
    for (const service of [claude, codex]) {
      const original = fixture(service, { default_model: service }, [astra, service]);
      expect((await verifyGatewayLaunch(original.checks)).runnerOverride).toBeUndefined();
    }
  });

  it('refuses unlisted Astra, Claude using Astra and other Codex defaults even when offered', async () => {
    for (const { checks } of [
      astraFixture(astra, [codex]),
      fixture(claude, { default_model: astra }, [claude, astra]),
      ...[
        'other.cap_gateway.coding_astra',
        'kit.cap_gateway.cap_assistant',
        'kit.cap_gateway.cap_judge',
        'system.ai.databricks-gpt-6-3-astra',
        'openai/' + astra,
        astra + '_other',
        'coding_astra',
      ].map((model) => astraFixture(model, [codex, astra, model])),
    ]) {
      await expect(verifyGatewayLaunch(checks)).rejects.toMatchObject(drift);
    }
  });

  const runnerDrift: [string, (runner: ReturnType<typeof astraFixture>) => void][] = [
    ['changed Sol default', ({ settings }) => (settings.parameters[0].default = 'openai/' + astra)],
    ['duplicate model', ({ settings }) => settings.parameters.push(settings.parameters[0])],
    ['missing effort', ({ settings }) => settings.parameters.pop()],
    ['duplicate effort', ({ settings }) => settings.parameters.push(settings.parameters[1])],
    ['changed effort default', ({ settings }) => (settings.parameters[1].default = 'high')],
    ['duplicate task', ({ settings }) => settings.tasks.push(settings.tasks[0])],
    ['hardcoded model', ({ args }) => (args[1] = 'openai/' + astra)],
    ['extra model', ({ args }) => args.push('--model=openai/' + codex)],
    ['missing effort argument', ({ args }) => args.splice(2)],
    ['wrong effort flag', ({ args }) => (args[2] = '--effort')],
    ['hardcoded effort', ({ args }) => (args[3] = 'reasoning_effort=high')],
    ['extra effort', ({ args }) => args.push('--agent-kwarg', 'reasoning_effort=low')],
    ['inline effort', ({ args }) => args.push('--agent-kwarg=reasoning_effort=low')],
    ['abbreviated agent kwarg', ({ args }) => args.push('--agent-k=reasoning_effort=low')],
    ['unknown abbreviated kwarg', ({ args }) => args.push('--agent-kwar', 'unknown=true')],
    ['policy tier override', ({ args }) => args.push('--policy-tier-kwarg=reasoning_effort=low')],
    ['abbreviated policy tier override', ({ args }) => args.push('--policy-tier-k=reasoning_effort=low')],
    ['duplicate effort reference', ({ args }) => args.push(args[3])],
    ['duplicate model reference', ({ args }) => args.push(args[1])],
  ];
  it.each(runnerDrift)('refuses an Astra override on runner drift (%s)', async (_, mutate) => {
    const runner = astraFixture();
    mutate(runner);
    await expect(verifyGatewayLaunch(runner.checks)).rejects.toMatchObject(drift);
  });

  it.each([claude, codex])('rechecks %s at review, confirmation and final dispatch', async (service) => {
    const { checks, reads, settings } = fixture(service, { default_model: service }, [other, service]);
    const review = await verifyGatewayLaunch(checks);
    const confirmed = await verifyGatewayLaunch(checks, review.binding);
    settings.parameters[0].default = 'anthropic/' + other;
    await expect(verifyGatewayDeployment(checks, confirmed.binding, confirmed.configHash)).rejects.toMatchObject(drift);
    expect(reads).toEqual(['42', '42', '42']);
  });

  it.each([claude, codex])('rejects a different default or unlisted runner for %s', async (service) => {
    for (const { checks } of [
      fixture(service, { default_model: other }, [service, other]),
      fixture(service, { default_model: service }, [other]),
      fixture(service, { default_model: null }),
      fixture(service, { default_model: service.replace('kit.', 'other.') }),
    ]) {
      await expect(verifyGatewayLaunch(checks)).rejects.toMatchObject(drift);
    }
  });

  it('uses the first offered service only for the documented Claude fallback', async () => {
    await expect(verifyGatewayLaunch(fixture(claude, {}).checks)).resolves.toHaveProperty('binding');
    await expect(verifyGatewayLaunch(fixture(claude, {}, [other, claude]).checks)).rejects.toMatchObject(drift);
    await expect(verifyGatewayLaunch(fixture(codex, {}).checks)).rejects.toMatchObject(drift);
  });

  it.each(['missing', 'duplicate', 'provider', 'hardcoded', 'override', 'task'])(
    'refuses runner drift (%s)',
    async (kind) => {
      const { checks, settings, args } = fixture();
      if (kind === 'missing') settings.parameters.pop();
      if (kind === 'duplicate') settings.parameters.push(settings.parameters[0]);
      if (kind === 'provider') settings.parameters[0].default = 'openai/' + claude;
      if (kind === 'hardcoded') args[1] = 'anthropic/' + other;
      if (kind === 'override') args.push('--model=anthropic/' + other);
      if (kind === 'task') settings.tasks.pop();
      await expect(verifyGatewayLaunch(checks)).rejects.toMatchObject(drift);
    }
  );

  it('leaves ordinary Gateway reviews independent of the guided runner contract', async () => {
    const { checks, reads } = fixture(claude, { default_model: other }, [other]);
    await verifyGatewayLaunch({ ...checks, studioJobId: undefined });
    expect(reads).toEqual([]);
  });
});
