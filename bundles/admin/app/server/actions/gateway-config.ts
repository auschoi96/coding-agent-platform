import { createHash } from 'node:crypto';
import { studioRunnerModel } from '../../shared/action-types';
import { canonicalJsonStringify } from '../../shared/study-types';
import { CODING_AGENT_UPDATE_MASK_KEYS, ENV_NAME_RE, parseJsonStrict, SHA256_RE } from '../input-edits';
import {
  classifyDatabricksError,
  installRecordPath,
  PLAIN_CATALOG_RE,
  type ApiCall,
  type SqlRunner,
} from '../install-record';
import { decodeExport, type KitEnv } from '../kit';
import { parseInputsManifestEntries } from '../tasks-staging';
import type { SignActionConfirmInput } from './confirm';
import { ActionRefused } from './refusal';

type Binding = NonNullable<SignActionConfirmInput['gateway_binding']>;
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function refuse(message: string): never {
  throw new ActionRefused(
    message,
    409,
    'Finish deploying the reviewed configuration, refresh Benchmarks and review the launch again.',
    'GATEWAY_CONFIG_DRIFT'
  );
}

// The Terraform update mask defines the comparison. Ignore API metadata, preserve array
// order and compare nested settings in full. Never include the settings in a response.
function managedHash(doc: unknown, harness: string): string {
  if (
    !isObj(doc) ||
    !Array.isArray(doc.enabled_agents) ||
    doc.enabled_agents.filter((entry) => isObj(entry) && entry.agent === harness).length !== 1
  ) {
    refuse('The selected harness must be enabled in the Gateway configuration.');
  }
  const managed = Object.fromEntries([...CODING_AGENT_UPDATE_MASK_KEYS].map((key) => [key, doc[key]]));
  return sha256(canonicalJsonStringify(managed));
}

// Check both links in cap-deploy's content-addressed tree: digest -> INPUTS -> file.
async function snapshot(
  sql: SqlRunner,
  env: KitEnv,
  digest: string,
  harness: string,
  customSuite?: string
): Promise<string> {
  const root = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${digest}`;
  async function read(path: string) {
    const rows = await sql(
      `SELECT value FROM read_files('${root}/${path}', format => 'text', wholeText => true) LIMIT 2`
    );
    if (rows.length !== 1 || !rows[0][0]?.trim()) refuse('An installed benchmark input is unavailable.');
    return rows[0][0];
  }
  const manifest = await read('INPUTS');
  if (sha256(manifest) !== digest) refuse('The inputs manifest does not match its recorded digest.');
  const entries = parseInputsManifestEntries(manifest);
  async function checked(path: string) {
    const matches = entries.filter((entry) => entry.path === path);
    if (matches.length !== 1) refuse('The selected suite or configuration is missing from the inputs manifest.');
    const text = await read(path);
    if (sha256(text) !== matches[0].sha256) refuse('An installed benchmark input has changed.');
    return text;
  }
  const [config] = await Promise.all([
    checked(`config/${env.target}/coding-agent-config.json`),
    customSuite ? checked(`evals/harbor/${customSuite}`) : undefined,
  ]);
  return managedHash(parseJsonStrict(config, 'coding-agent-config.json'), harness);
}

// As in Changes, Jobs is available to the app SP only. This is a read-only check
// of the bootstrap Job after the OBO approver gate. Never infer idle from delayed SQL.
async function checkDeployJob(sp: ApiCall, target: string, release: string) {
  const name = `cap-deploy-${target}`;
  const list = await sp('GET', '/api/2.2/jobs/list', { name });
  if (!isObj(list) || !Array.isArray(list.jobs) || list.jobs.length !== 1 || list.next_page_token || list.has_more) {
    refuse('Cannot uniquely identify the deployment Job.');
  }
  const job: unknown = list.jobs[0];
  if (
    !isObj(job) ||
    !isObj(job.settings) ||
    job.settings.name !== name ||
    !isObj(job.settings.tags) ||
    job.settings.tags.cap_kit !== 'bootstrap' ||
    job.settings.tags.cap_env !== target ||
    (typeof job.job_id !== 'number' && typeof job.job_id !== 'string') ||
    !/^[1-9]\d*$/.test(String(job.job_id))
  ) {
    refuse('Cannot verify the deployment Job identity.');
  }
  const job_id = String(job.job_id);
  const got = await sp('GET', '/api/2.2/jobs/get', { job_id });
  const settings = isObj(got) && isObj(got.settings) ? got.settings : null;
  const task: unknown = Array.isArray(settings?.tasks) && settings.tasks.length === 1 ? settings.tasks[0] : null;
  const argv = isObj(task) && isObj(task.python_wheel_task) ? task.python_wheel_task.parameters : null;
  if (
    !isObj(got) ||
    String(got.job_id) !== job_id ||
    settings?.name !== name ||
    !Array.isArray(argv) ||
    !['--release', '--env'].every((key) => {
      const i = argv.indexOf(key);
      return i >= 0 && i === argv.lastIndexOf(key) && argv[i + 1] === (key === '--release' ? release : target);
    })
  ) {
    refuse('The deployment Job is not pinned to the installed release. An upgrade may be pending.');
  }
  const active = await sp('GET', '/api/2.2/jobs/runs/list', { job_id, active_only: 'true', limit: '1' });
  if (
    !isObj(active) ||
    active.error_code ||
    active.next_page_token ||
    active.has_more ||
    (active.runs !== undefined && (!Array.isArray(active.runs) || active.runs.length !== 0))
  ) {
    refuse('The deployment Job is busy or its status could not be verified.');
  }
}

interface GatewayChecks {
  env: KitEnv;
  obo: ApiCall;
  sql: SqlRunner;
  sp: ApiCall;
  harness: string;
  /** Only for a guided suite. Use the broker's resolved (on confirm, signed) Job ID. */
  studioJobId?: string;
  reviewed: string;
  suite: string;
  isShippedSuite: () => Promise<boolean>;
}

// The live config has already matched the reviewed, content-addressed snapshot.
// A matching snapshot alone says nothing about the model used when the runner
// receives no model override. Check the actual Job and its Harbor argument too.
async function verifyStudioRunner(checks: GatewayChecks, jobId: string, doc: unknown) {
  const { harness, env, sp } = checks;
  const claude = harness === 'CODING_AGENT_CLAUDE_CODE';
  if ((!claude && harness !== 'CODING_AGENT_CODEX') || !/^[1-9]\d*$/.test(jobId)) {
    refuse('Cannot verify the selected evaluation runner.');
  }
  const model = studioRunnerModel(claude ? 'cap_harbor_regression' : 'cap_harbor_codex', env.catalog);
  const service = model.slice(model.indexOf('/') + 1);
  const agents: unknown[] = isObj(doc) && Array.isArray(doc.enabled_agents) ? doc.enabled_agents : [];
  const agent = agents.find((item) => isObj(item) && item.agent === harness);
  const config = isObj(agent) && isObj(agent.config) ? agent.config : {};
  const offered = isObj(config.models) ? config.models.model_services : undefined;
  const defaults = config.default_models;
  if (!Array.isArray(offered) || !offered.includes(service) || (defaults !== undefined && !isObj(defaults))) {
    refuse('The selected agent must offer the required runner model. Check its installed model list.');
  }
  // Only Claude's managed settings fall back to the first offered model
  // (infra/terraform/workspace/modules/client-files/main.tf).
  const effective: unknown =
    defaults && 'default_model' in defaults ? defaults.default_model : claude ? offered[0] : undefined;
  if (effective !== service) {
    refuse(
      'The selected agent’s default model does not match the required runner model. Review its settings or choose another agent.'
    );
  }

  const job = await sp('GET', '/api/2.2/jobs/get', { job_id: jobId });
  if (!isObj(job) || String(job.job_id) !== jobId || job.next_page_token || !isObj(job.settings)) {
    refuse('Cannot verify the evaluation runner’s model settings.');
  }
  const { parameters, tasks } = job.settings;
  const models: unknown[] = Array.isArray(parameters) ? parameters.filter((p) => isObj(p) && p.name === 'model') : [];
  const harbor: unknown[] = Array.isArray(tasks) ? tasks.filter((t) => isObj(t) && t.task_key === 'harbor') : [];
  const task = harbor.length === 1 && isObj(harbor[0]) ? harbor[0].python_wheel_task : null;
  const args = isObj(task) ? task.parameters : null;
  if (
    models.length !== 1 ||
    !isObj(models[0]) ||
    models[0].default !== model ||
    !Array.isArray(args) ||
    args.filter((arg) => typeof arg === 'string' && (arg === '--model' || arg.startsWith('--model='))).length !== 1 ||
    !args.includes('--model') ||
    args[args.indexOf('--model') + 1] !== '{{job.parameters.model}}'
  ) {
    refuse('The evaluation runner cannot be verified to use the required model. Check the deployed runner settings.');
  }
}

async function installation({ env, obo }: GatewayChecks, expected?: Binding): Promise<Binding> {
  const record = decodeExport(
    await obo('GET', '/api/2.0/workspace/export', { path: installRecordPath(env.kitFolder), format: 'SOURCE' })
  );
  if (
    !isObj(record) ||
    record.environment !== env.target ||
    record.status !== 'finished' ||
    ('admin_code_at' in record && (typeof record.admin_code_at !== 'string' || !record.admin_code_at.trim())) ||
    typeof record.release !== 'string' ||
    !SHA256_RE.test(record.release) ||
    typeof record.inputs_digest !== 'string' ||
    !SHA256_RE.test(record.inputs_digest)
  ) {
    refuse('A finished installation with no pending app deployment is required.');
  }
  if (
    expected &&
    (expected.installed_inputs_digest !== record.inputs_digest || expected.installed_release !== record.release)
  ) {
    refuse('The installed inputs or release changed after review.');
  }
  return { installed_inputs_digest: record.inputs_digest, installed_release: record.release };
}

// Do not propagate parser, SQL or API errors. They may contain config fragments.
function sanitized(error: unknown): never {
  if (error instanceof ActionRefused) throw error;
  const kind = classifyDatabricksError(error);
  if (kind === 'not_found') refuse('A required suite, Gateway snapshot or deployment resource is missing.');
  throw new ActionRefused(
    'Could not verify the Gateway configuration, suite or deployment.',
    kind === 'permission_denied' ? 403 : 503,
    'Check access to the installed inputs, Gateway and deployment status, then review the launch again.',
    'GATEWAY_CONFIG_DRIFT'
  );
}

export async function verifyGatewayDeployment(checks: GatewayChecks, expected: Binding, configHash: string) {
  try {
    const live = await checks.obo('GET', '/api/ai-gateway/v2/coding-agent-configs');
    if (
      !isObj(live) ||
      live.next_page_token ||
      !Array.isArray(live.coding_agent_configs) ||
      live.coding_agent_configs.length !== 1 ||
      managedHash(live.coding_agent_configs[0], checks.harness) !== configHash
    ) {
      refuse('The live Gateway configuration does not match the reviewed snapshot.');
    }
    if (checks.studioJobId !== undefined) {
      await verifyStudioRunner(checks, checks.studioJobId, live.coding_agent_configs[0]);
    }
    await installation(checks, expected);
    await checkDeployJob(checks.sp, checks.env.target, expected.installed_release);
  } catch (error) {
    sanitized(error);
  }
}

export async function verifyGatewayLaunch(checks: GatewayChecks, expected?: Binding) {
  const { env, reviewed, sql, harness, suite } = checks;
  try {
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !ENV_NAME_RE.test(env.target) || !SHA256_RE.test(reviewed)) {
      refuse('Invalid Gateway snapshot reference.');
    }
    const binding = await installation(checks, expected);
    const current = binding.installed_inputs_digest;
    const custom = suite.startsWith(`envs/${env.target}/suites/`);
    if (!custom && !(await checks.isShippedSuite())) refuse('The selected suite is not installed in this environment.');
    if (reviewed !== current) {
      // Match RollbackPartDialog history, which includes approved base snapshots.
      const approvals = await sql(
        'SELECT 1 FROM IDENTIFIER(:tbl) WHERE env = :env AND (tree_inputs = :digest OR base_inputs = :digest) LIMIT 1',
        { tbl: `${env.catalog}.cap_obs.change_approvals_v1`, env: env.target, digest: reviewed }
      );
      if (approvals[0]?.[0] !== '1') refuse('The snapshot is outside this environment’s approved history.');
    }
    const configHash = await snapshot(sql, env, current, harness, custom ? suite : undefined);
    if (reviewed !== current && (await snapshot(sql, env, reviewed, harness)) !== configHash) {
      refuse('The reviewed Gateway configuration has not been installed.');
    }
    await verifyGatewayDeployment(checks, binding, configHash);
    return { binding, configHash };
  } catch (error) {
    sanitized(error);
  }
}
