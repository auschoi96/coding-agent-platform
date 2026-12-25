import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_BATCH_IMPORT_TASKS } from '../../shared/benchmark-types';
import type { StudyMetricTemplateSpec } from '../../shared/study-types';
import { matchesInstalledScoring } from './installed-metrics';
import { unavailableStudioInventory, type StudioInventory } from '../../shared/studio-readiness';
import { scanTextForSensitiveTerms, type StudyClaimsMatrix } from '../../shared/study-types';
import { checkLookupDraft, lookupMetadata, lookupNotice } from './study-lookup';
import { isSecretKeyName, mapWithConcurrency } from '../changes';
import {
  ENV_NAME_RE,
  MAX_SUITE_TASKS,
  parseJsonStrict,
  parsePlainKitYaml,
  SHA256_RE,
  SKILL_ID_RE,
  SUITE_NAME_RE,
} from '../input-edits';
import { installRecordPath, PLAIN_CATALOG_RE, type ApiCall, type SqlRunner } from '../install-record';
import { redactSecrets } from '../redact';
import {
  computeHarborTaskChecksum,
  MAX_TASK_FILES,
  parseInputsManifestEntries,
  parseProofReceiptJson,
  parseTaskNameFromToml,
  TASK_SAFE_ID_RE,
  validateTaskRelPath,
} from '../tasks-staging';
import { discoverCodexModels } from './studio-models';
import { discoverRegistryImages } from './studio-registry';

interface DiscoveryInput {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  registryApiCall?: ApiCall;
  runSql: SqlRunner;
  readVolumeFileBytesObo: (path: string, limit: number) => Promise<Uint8Array>;
  query: string;
  denylist: string[];
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const tokens = (value: string) =>
  value
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9]{2,}/g) ?? [];
const generic = new Set(
  (
    'sdk sdks factory factories agent agents coding benchmark suite eval test tests the for with and how good can use ' +
    'using our this that from does my to an in it is of on as at or do we are what which have has want please ' +
    'only pilot current control comparison new try start fresh offline run runs task tasks example examples ' +
    'data project projects customer customers team checks work settings build builds results output outputs files ' +
    'draft separate attempts each case per same setup version install installing package testing ' +
    'ontology genie unity mcp codex claude astra gpt access tools tool service workspace model models ' +
    'evaluation evaluations agent existing design document reviewed controlled compare comparing study studies ' +
    'available setup original baseline summary attached file common question questions answers answer accuracy ' +
    'source sources definitions rule rules lookup control controls approved missing business measure verified ' +
    'report reporting evidence quality metric metrics launch code assistant catalog published domain'
  ).split(' ')
);
const runtimeTerms = new Set(
  'install installed setup package project build clean python examples available tools'.split(' ')
);

function filters({ query, denylist }: DiscoveryInput) {
  const words = tokens(query.slice(0, 1024)).filter((word) => !/^\d+$/.test(word));
  const terms = new Set(words);
  // A product named in the request anchors matching, even if a follow-up
  // also says "pilot", "offline" or "output only".
  function namedProducts(categories: string[]) {
    return new Set(
      words.flatMap((word, i) => {
        const prior = words[i - 1];
        return categories.includes(word) && prior && !generic.has(prior) && !runtimeTerms.has(prior) ? [prior] : [];
      })
    );
  }
  const products = namedProducts(['sdk', 'sdks']);
  const scoped = [...(products.size ? products : terms)].filter((t) => !generic.has(t));
  function score(name: string, runtimeOnly = false, scope = scoped) {
    const parts = new Set(tokens(name));
    // A shared category such as "SDK" does not identify the requested product.
    if (!scope.some((t) => parts.has(t) && !(runtimeOnly && runtimeTerms.has(t)))) return 0;
    return [...terms].filter((t) => parts.has(t)).length;
  }
  function safe(name: string) {
    const words = name.replace(/[._+-]+/g, ' ');
    const dashed = name.replace(/_/g, '-');
    return (
      !isSecretKeyName(words) &&
      !/(?:^| )(?:oauth|id rsa|id ed25519|databrickscfg|env|pem|key|p12|pfx|scrub denylist)(?: |$)/i.test(words) &&
      redactSecrets(name) === name &&
      redactSecrets(dashed) === dashed &&
      !scanTextForSensitiveTerms([name, words, dashed].join('\n'), denylist).length
    );
  }
  // Only the product-bearing leaf can earn a match. A catalog or category like "kit" is not a product.
  const assetProducts = namedProducts(['sdk', 'sdks', 'kit', 'kits']);
  const assetTerms = (assetProducts.size ? [...assetProducts] : scoped).filter(
    (t) => !runtimeTerms.has(t) && !['kit', 'kits', 'skill', 'skills', 'image', 'images', 'registry'].includes(t)
  );
  const assetScore = assetTerms.length ? (name: string) => score(name, true, assetTerms) : null;
  return { score, safe, assetScore };
}
type Filters = ReturnType<typeof filters>;

type InstallReader = Pick<DiscoveryInput, 'apiCall' | 'kitFolder' | 'target' | 'catalog' | 'readVolumeFileBytesObo'>;

async function installed({ apiCall, kitFolder, target, catalog }: InstallReader) {
  const response = await apiCall('GET', '/api/2.0/workspace/export', {
    path: installRecordPath(kitFolder),
    format: 'SOURCE',
  });
  if (!object(response) || typeof response.content !== 'string' || response.content.length > 128 * 1024)
    throw new Error();
  const record = parseJsonStrict(Buffer.from(response.content, 'base64').toString('utf8'), 'install');
  if (
    !object(record) ||
    record.status !== 'finished' ||
    record.environment !== target ||
    ('catalog' in record && record.catalog !== catalog) ||
    ('admin_code_at' in record && (typeof record.admin_code_at !== 'string' || !record.admin_code_at.trim())) ||
    typeof record.release !== 'string' ||
    !SHA256_RE.test(record.release) ||
    typeof record.inputs_digest !== 'string' ||
    !SHA256_RE.test(record.inputs_digest)
  )
    throw new Error();
  return { release: record.release, inputs: record.inputs_digest };
}

async function snapshot({ catalog, target, readVolumeFileBytesObo }: InstallReader, inputs: string) {
  const root = `/Volumes/${catalog}/cap_ops/inputs/${target}/${inputs}/`;
  async function checked(path: string, hash: string, limit: number) {
    const bytes = await readVolumeFileBytesObo(root + path, limit);
    if (bytes.byteLength > limit || createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  const raw = await checked('INPUTS', inputs, 4 * 1024 * 1024);
  const entries = parseInputsManifestEntries(raw);
  if (
    !entries.length ||
    entries.length > 32000 ||
    entries.map((e) => `${e.mode} ${e.sha256} ${e.path}\n`).join('') !== raw
  )
    throw new Error();
  const index = new Map<string, string>();
  let previous = '';
  for (const { mode, path, sha256 } of entries) {
    if (
      !['100644', '100755'].includes(mode) ||
      Buffer.compare(Buffer.from(previous), Buffer.from(path)) >= 0 ||
      path.includes('\\') ||
      path.split('/').some((p) => !p || p === '.' || p === '..')
    )
      throw new Error();
    index.set(path, sha256);
    previous = path;
  }
  async function read(path: string, limit: number) {
    const hash = index.get(path);
    if (!hash) throw new Error();
    return checked(path, hash, limit);
  }
  return { index, read };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** Only a dedicated, single-service group governed by the installed kill switch may be used. */
export async function readerModelEnabled(input: InstallReader, workspace: string, model: string) {
  const { inputs, release } = await installed(input);
  const files = await snapshot(input, inputs);
  const leaf = model.split('.').pop();
  if (leaf !== 'coding_astra' && leaf !== 'coding_default') return false;
  const name = 'cap-study-model-' + workspace + '-' + input.target + '-' + leaf;
  const [config, disabled, published] = await Promise.all(
    ['kit.yaml', 'kill-switch.json', 'coding-agent-config.json'].map((file) =>
      files.read('config/' + input.target + '/' + file, 1024 * 1024)
    )
  );
  const kit = z
    .object({
      catalog: z.string(),
      workspace_id: z.string(),
      terraform: z.object({
        model_service_users: z.array(z.string()),
        study_reader_model_services: z.array(z.enum(['coding_astra', 'coding_default'])).default([]),
        pilot_model_service_users: z.record(z.string(), z.array(z.string())).default({}),
        developer_owned_model_services: z.array(z.string()).default([]),
      }),
    })
    .parse(parsePlainKitYaml(config));
  const killed = z
    .object({ killed_model_services: z.array(z.string()) })
    .parse(parseJsonStrict(disabled, 'Model availability'));
  const group = kit.terraform.pilot_model_service_users;
  const agent = leaf === 'coding_astra' ? 'CODING_AGENT_CODEX' : 'CODING_AGENT_CLAUDE_CODE';
  const agents = z
    .object({ enabled_agents: z.array(z.object({ agent: z.string(), config: z.unknown() })) })
    .parse(parseJsonStrict(published, 'Published agent settings'))
    .enabled_agents.filter((v) => v.agent === agent);
  if (agents.length !== 1) return false;
  const offers = z.object({ models: z.object({ model_services: z.array(z.string()) }) }).parse(agents[0].config)
    .models.model_services;
  const names = new Set([leaf, input.catalog + '.cap_gateway.' + leaf, model]);
  const after = await installed(input);
  return (
    inputs === after.inputs &&
    release === after.release &&
    kit.catalog === input.catalog &&
    kit.workspace_id === workspace &&
    kit.terraform.study_reader_model_services.includes(leaf) &&
    !Object.prototype.hasOwnProperty.call(group, leaf) &&
    !kit.terraform.developer_owned_model_services.includes(leaf) &&
    !kit.terraform.model_service_users.includes(name) &&
    !Object.values(group).some((list) => list.includes(name)) &&
    offers.some((v) => names.has(v)) &&
    !killed.killed_model_services.some((v) => names.has(v))
  );
}

const suiteSchema = z.strictObject({
  environment: z.strictObject({ force_build: z.boolean() }).optional(),
  tasks: z
    .array(z.strictObject({ path: z.string().regex(/^tasks\/[a-z0-9_-]+\/[a-z0-9_-]+$/) }))
    .min(1)
    .max(MAX_SUITE_TASKS),
});

// A reused suite must carry the exact reviewed lookup contracts. A proof for
// a local-only task with the same slug would otherwise authorize paid work.
export async function verifyInstalledLookups(
  input: InstallReader,
  matrix: StudyClaimsMatrix,
  ontology: boolean,
  metrics?: StudyMetricTemplateSpec[] | null,
  allowedExecutables?: readonly string[],
  requireProof = false
) {
  // The lookup-only check has no catalog. Sealing always supplies one and
  // requires a verified scoring match for every case, regardless of origin.
  if (metrics === undefined && !matrix.rows.some((row) => row.lookup)) return;
  const path = matrix.suite_name ?? '';
  const prefix = `envs/${input.target}/suites/`;
  if (!path.startsWith(prefix) || !path.endsWith('.yaml') || !SUITE_NAME_RE.test(path.slice(prefix.length, -5)))
    throw new Error();
  const record = await installed(input);
  const snap = await snapshot(input, record.inputs);
  const suite = suiteSchema.parse(parsePlainKitYaml(await snap.read('evals/harbor/' + path, 64 * 1024)));
  const entries = new Map(suite.tasks.map(({ path }) => [path.split('/')[2], path]));
  if (
    entries.size !== suite.tasks.length ||
    entries.size !== matrix.rows.length ||
    new Set(matrix.rows.map((row) => row.task_slug)).size !== entries.size
  )
    throw new Error();
  const definitions = new Map<string, string>();
  await mapWithConcurrency(matrix.rows, 4, async (row) => {
    const member = entries.get(row.task_slug);
    if (!member) throw new Error();
    const task = 'evals/harbor/' + member + '/';
    const collectors = task + 'tests/collectors.json';
    if (
      metrics !== undefined &&
      !matchesInstalledScoring(
        row,
        metrics,
        await snap.read(task + 'tests/metrics.json', 64 * 1024),
        snap.index.has(collectors) ? await snap.read(collectors, 64 * 1024) : undefined,
        allowedExecutables
      )
    )
      throw new Error('Installed metrics differ from the study.');
    const toml = await snap.read(task + 'task.toml', 64 * 1024);
    definitions.set(member.slice(6), toml);
    const expected = row.lookup ? lookupMetadata(row.lookup) : [];
    const actual = toml.split(/\r?\n/).filter((line) => /^\s*studio_lookup_/.test(line));
    if (
      parseTaskNameFromToml(toml) !== member.slice(6) ||
      actual.length !== expected.length ||
      actual.some((line, i) => line !== expected[i])
    )
      throw new Error();
    if (row.lookup) {
      const instruction = await snap.read(task + 'instruction.md', 64 * 1024);
      const notice = lookupNotice(ontology);
      if (!instruction.trimEnd().endsWith(notice)) throw new Error();
      checkLookupDraft(row.lookup, instruction.trimEnd().slice(0, -notice.length), []);
    }
  });
  const tasks = [...definitions.keys()];
  if (requireProof) {
    const proved = await proofCount(snap, `evals/harbor/envs/${input.target}/`, tasks, definitions);
    if (proved !== entries.size) throw new Error('The installed tasks need matching proof.');
  }
  // Harbor hashes sorted unique task checksums without canaries. A guided
  // study expects a reference for every case. Never guess which to exclude.
  const profilePath = 'evals/harbor/' + path.replace(/\.yaml$/, '.profile.yaml');
  if (snap.index.has(profilePath)) {
    const { canaries } = parsePlainKitYaml(await snap.read(profilePath, 128 * 1024));
    if (canaries !== undefined && !(Array.isArray(canaries) && !canaries.length)) throw new Error();
  }
  const checksums = new Set(tasks.map((task) => computeHarborTaskChecksum(taskFiles(snap.index, task))));
  const suiteDigest = createHash('sha256')
    .update([...checksums].sort().join('\n'))
    .digest('hex');
  const after = await installed(input);
  if (record.inputs !== after.inputs || record.release !== after.release) throw new Error();
  return { ...record, suiteDigest };
}

function taskFiles(index: Map<string, string>, task: string) {
  const prefix = 'evals/harbor/tasks/' + task + '/';
  const tree = new Map<string, string>();
  for (const [path, sha] of index) {
    if (!path.startsWith(prefix)) continue;
    if (tree.size >= MAX_TASK_FILES) throw new Error();
    tree.set(validateTaskRelPath(path.slice(prefix.length)), sha);
  }
  return tree;
}

// Receipts describe the installed tree only. Never load trials, instructions, graders or solutions.
async function proofCount({ index, read }: Snapshot, env: string, tasks: string[], definitions?: Map<string, string>) {
  const withReceipt = tasks.filter((t) => index.has(env + 'proofs/' + t + '.json'));
  if (withReceipt.length > (definitions ? MAX_SUITE_TASKS : MAX_BATCH_IMPORT_TASKS)) return null;
  async function proofId(task: string) {
    const [taskRepo, taskSlug] = task.split('/');
    const prefix = 'evals/harbor/tasks/' + task + '/';
    const tree = taskFiles(index, task);
    if (
      !['task.toml', 'instruction.md', 'environment/Dockerfile', 'tests/test.sh', 'solution/solve.sh'].every((f) =>
        tree.has(f)
      )
    )
      return null;
    const raw = await read(env + 'proofs/' + task + '.json', 4096);
    const doc = parseJsonStrict(raw, 'proof');
    const receipt = parseProofReceiptJson(raw, { taskRepo, taskSlug });
    if (
      !receipt ||
      !object(doc) ||
      doc.task_checksum !== computeHarborTaskChecksum(tree) ||
      !z.iso.datetime().safeParse(receipt.provenAt).success ||
      Date.parse(receipt.provenAt) > Date.now()
    )
      return null;
    const toml = definitions?.get(task) ?? (await read(prefix + 'task.toml', 64 * 1024));
    const metadata = toml.split(/^[ \t]*\[metadata\][ \t]*(?:#.*)?$/m);
    if (parseTaskNameFromToml(toml) !== task || metadata.length !== 2) return null;
    const stamps = metadata[1]
      .split(/^[ \t]*\[/m, 1)[0]
      .split(/\r?\n/)
      .filter((l) => /^\s*proof_status\s*=/.test(l));
    return stamps.length === 1 && stamps[0].trim() === 'proof_status = "proven"' ? receipt.proofId : null;
  }
  const proofs = await mapWithConcurrency(withReceipt, 4, (task) => proofId(task).catch(() => undefined));
  if (proofs.includes(undefined)) return null;
  const ids = proofs.filter((id) => typeof id === 'string');
  return new Set(ids).size === ids.length ? ids.length : null;
}

function installedSkills(
  { index }: Snapshot,
  { assetScore, safe }: Filters
): NonNullable<StudioInventory['installedSkills']> {
  const paths = new Set<string>();
  if (!assetScore) return { state: 'checked', paths: [] };
  for (const path of index.keys()) {
    if (!path.startsWith('skills/')) continue;
    const [, name, version, nested] = path.split('/', 4);
    if (!nested || !assetScore(name) || !safe(name)) continue;
    const root = `skills/${name}/${version}`;
    // An incomplete version could otherwise make a different version appear to be the only choice.
    if (
      nested !== name ||
      SKILL_ID_RE.exec(name + '-' + version)?.[1] !== name ||
      !safe(version) ||
      !index.has(`${root}/${name}/SKILL.md`)
    )
      return { state: 'partial', paths: [] };
    paths.add(root);
    if (paths.size > 8) return { state: 'partial', paths: [] };
  }
  return { state: 'checked', paths: [...paths] };
}

async function suites(
  input: DiscoveryInput,
  snap: Snapshot,
  { score, safe }: Filters
): Promise<StudioInventory['suites']> {
  const env = `evals/harbor/envs/${input.target}/`;
  const prefix = env + 'suites/';
  const names = [...snap.index.keys()]
    .filter((p) => p.startsWith(prefix) && p.endsWith('.yaml'))
    .map((p) => p.slice(prefix.length, -5))
    .filter((n) => SUITE_NAME_RE.test(n));
  const ranked = names.map((name) => ({ name, rank: score(name) })).sort((a, b) => b.rank - a.rank);
  let partial = ranked.length > 24;
  const found = await mapWithConcurrency(ranked.slice(0, 24), 4, async ({ name }) => {
    try {
      if (!safe(name)) throw new Error();
      const raw = await snap.read(prefix + name + '.yaml', 64 * 1024);
      const suite = suiteSchema.parse(parsePlainKitYaml(raw));
      const tasks = suite.tasks.map(({ path }) => path.slice('tasks/'.length));
      if (
        new Set(tasks).size !== tasks.length ||
        tasks.some((t) => !t.split('/').every((p) => TASK_SAFE_ID_RE.test(p)))
      )
        throw new Error();
      const rank = score([name, ...tasks].join(' '));
      if (!rank) return null;
      if (!safe(tasks.join(' ').replace(/\//g, ' '))) throw new Error();
      const examples = tasks
        .map((t) => t.split('/')[1])
        .map((slug) => ({ slug, rank: score(slug) }))
        .sort((a, b) => b.rank - a.rank)
        .slice(0, 4)
        .map((e) => e.slug);
      return { name, rank, tasks, examples };
    } catch {
      partial = true;
      return null;
    }
  });
  const matches: StudioInventory['suites']['matches'] = [];
  for (const { name, tasks, examples } of found
    .filter((f) => f !== null)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 3)) {
    const count = await proofCount(snap, env, tasks).catch(() => null);
    if (count === null) partial = true;
    matches.push({ name, examples, taskCount: tasks.length, proofCount: count });
  }
  return { state: partial ? 'partial' : 'checked', matches };
}

async function installedAssets(input: DiscoveryInput, filter: Filters) {
  const first = await installed(input);
  const snap = await snapshot(input, first.inputs);
  const skills = installedSkills(snap, filter);
  const suiteInventory = await suites(input, snap, filter);
  const last = await installed(input);
  if (last.inputs !== first.inputs || last.release !== first.release) throw new Error();
  return { suites: suiteInventory, installedSkills: skills };
}

// List one page at the root and one at each known category. Never follow a returned path.
const categories = [
  'byo',
  'wheelhouse',
  'wheels',
  'command_configs',
  'requirements',
  'subagents',
  'instructions',
  'dropins',
  'claude_dropins',
];
async function runtime(
  { catalog, apiCall }: DiscoveryInput,
  { score, safe }: Filters
): Promise<StudioInventory['runtime']> {
  const root = `/Volumes/${catalog}/cap_evals/study_config`;
  let partial = false;
  async function list(category: string) {
    const dir = category ? root + '/' + category : root;
    const response = await apiCall('GET', '/api/2.0/fs/directories' + dir, { page_size: '100' });
    if (!object(response) || !Array.isArray(response.contents)) throw new Error();
    if (response.next_page_token || response.contents.length > 100) partial = true;
    const entries: Array<{ kind: string; name: string }> = [];
    for (const item of response.contents.slice(0, 100)) {
      if (!object(item)) continue;
      const name =
        item.name ?? (typeof item.path === 'string' ? item.path.replace(/\/$/, '').split('/').pop() : undefined);
      if (
        typeof name !== 'string' ||
        !/^[a-z0-9][a-z0-9_.+-]{0,127}$/i.test(name) ||
        name.includes('..') ||
        (item.path !== undefined && item.path !== dir + '/' + name && item.path !== dir + '/' + name + '/')
      )
        continue;
      if (item.is_directory === true) entries.push({ kind: category || 'directory', name });
      else if (item.is_directory === false && /\.(whl|zip|lock|txt|md|py)$/i.test(name))
        entries.push({ kind: name.split('.').pop()!.toLowerCase(), name });
    }
    return entries;
  }
  const top = await list('');
  const dirs = categories.filter((c) => top.some((e) => e.kind === 'directory' && e.name === c));
  const groups = await mapWithConcurrency(dirs, 3, async (c) => {
    try {
      return await list(c);
    } catch {
      partial = true;
      return [];
    }
  });
  const matches = [...top, ...groups.flat()]
    .filter((e) => score(e.name, true) > 0 && safe(e.name))
    .sort((a, b) => score(b.name) - score(a.name));
  return { state: partial || matches.length > 8 ? 'partial' : 'checked', matches: matches.slice(0, 8) };
}

async function published(
  { apiCall, registryApiCall, catalog }: DiscoveryInput,
  { safe }: Filters
): Promise<StudioInventory['published']> {
  const response = await apiCall('GET', '/api/ai-gateway/v2/coding-agent-configs');
  if (!object(response) || 'error_code' in response || !Array.isArray(response.coding_agent_configs)) throw new Error();
  const result: StudioInventory['published'] = { state: 'checked', agents: [], skills: [], tools: [] };
  const configs: unknown[] = response.coding_agent_configs;
  if (!configs.length) return result;
  const cfg = configs[0];
  if (configs.length !== 1 || !object(cfg) || !Array.isArray(cfg.enabled_agents)) throw new Error();
  const valid = (v: unknown): v is string =>
    typeof v === 'string' && v.length <= 192 && /^[\w-]+(?:\.[\w-]+){2}$/.test(v) && safe(v);
  function names(selector: unknown) {
    if (selector === undefined) return [];
    const values: unknown = object(selector) ? selector.names : selector;
    if (!Array.isArray(values)) {
      result.state = 'partial';
      return [];
    }
    const clean = values.slice(0, 24).filter(valid);
    if (clean.length !== values.length) result.state = 'partial';
    return clean;
  }
  result.skills = names(cfg.skills);
  result.tools = names(cfg.mcp_servers);
  let codexOffers: unknown;
  if (cfg.enabled_agents.length > 32) result.state = 'partial';
  for (const item of cfg.enabled_agents.slice(0, 32)) {
    if (!object(item)) continue;
    const harness =
      item.agent === 'CODING_AGENT_CLAUDE_CODE' ? 'claude-code' : item.agent === 'CODING_AGENT_CODEX' ? 'codex' : null;
    if (!harness) continue;
    const defaults = object(item.config) ? item.config.default_models : null;
    const model = object(defaults) ? defaults.default_model : null;
    const defaultModel = valid(model) ? model : null;
    if (!defaultModel) result.state = 'partial';
    result.agents.push({ harness, model: defaultModel });
    if (harness === 'codex' && object(item.config) && object(item.config.models))
      codexOffers = item.config.models.model_services;
  }
  // Only an unambiguous, caller-visible Codex configuration may select services for metadata reads.
  if (
    !response.next_page_token &&
    cfg.enabled_agents.length <= 32 &&
    result.agents.filter((a) => a.harness === 'codex').length === 1
  ) {
    const models = await discoverCodexModels(registryApiCall, catalog, codexOffers, safe);
    if (models.length) result.models = models;
  }
  return result;
}

// Invoked after the caller's OBO approver check. Only registry and model metadata use the dedicated reader.
export async function discoverStudioAssets(input: DiscoveryInput): Promise<StudioInventory> {
  const result: StudioInventory = {
    ...unavailableStudioInventory(),
    registry: { state: 'unavailable', matches: [] },
    installedSkills: { state: 'unavailable', paths: [] },
  };
  if (
    !PLAIN_CATALOG_RE.test(input.catalog) ||
    !ENV_NAME_RE.test(input.target) ||
    !/^\/(?:[a-zA-Z0-9_@+-][a-zA-Z0-9_.@+ -]*\/)*[a-zA-Z0-9_@+-][a-zA-Z0-9_.@+ -]*\/?$/.test(input.kitFolder)
  )
    return result;
  const filter = filters(input);
  const [assets, runtimeInventory, configuration, registry] = await Promise.all([
    installedAssets(input, filter).catch(() => ({ suites: result.suites, installedSkills: result.installedSkills })),
    runtime(input, filter).catch(() => result.runtime),
    published(input, filter).catch(() => result.published),
    discoverRegistryImages(input.registryApiCall, input.catalog, filter).catch(() => result.registry),
  ]);
  return { ...assets, runtime: runtimeInventory, published: configuration, registry };
}
