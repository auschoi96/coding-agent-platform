import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyGatewayDeployment, verifyGatewayLaunch } from '@app/server/actions/gateway-config';
import { kitEnv } from '@app/server/kit';
import type { ApiCall, SqlRunner } from '@app/server/install-record';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const claude = 'kit.cap_gateway.coding_default';
const codex = 'kit.cap_gateway.coding_codex';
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

describe('Guided suite runner model', () => {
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
