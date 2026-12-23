import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import { expect, it, vi } from 'vitest';
import { runSqlStatement, type AsUser, type SqlRunner } from '@app/server/install-record';
import { assertStudioSuiteReady, readReviewedSuite, registerStudioSuites } from '@app/server/studio-suites';
import { computeHarborTaskChecksum } from '@app/server/tasks-staging';
import { readVolumeStreamBounded } from '@app/server/volume-stream';
import type { StudioSuiteVersions } from '@app/shared/studio-suites';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('@databricks/appkit', () => ({ getExecutionContext: () => ({ client: { apiClient: { request } } }) }));
const env = {
  catalog: 'kit',
  target: 'prod',
  workspaceId: '123',
  workspaceUrl: 'https://example.invalid',
  warehouse: 'sql',
  probeAppId: '',
  kitFolder: '/Workspace/kit',
};
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const suite = 'envs/prod/suites/charges.yaml';
const taskName = 'reports/total';
const task = 'tasks/' + taskName;
const root = 'evals/harbor/';
const inbox = '/api/2.0/fs/files/Volumes/kit/cap_ops/inputs/prod/';
const unseen = 'must not appear in response';
const records = 'envs/prod/proofs/reports/total.json';

function snapshot(
  options: {
    taskCount?: number;
    proof?: string;
    provenAt?: string;
    config?: string;
    accepted?: string;
    input?: string;
    test?: string;
    profile?: string;
    toml?: string;
    yaml?: string;
    metrics?: string;
    extra?: string;
  } = {}
) {
  const tree = new Map<string, string>();
  const checksums: Record<string, string> = {};
  for (let i = 1; i <= (options.taskCount ?? 1); i++) {
    const name = i === 1 ? taskName : taskName + '-' + i;
    const files: Record<string, string> = {
      'task.toml': options.toml ?? `[task]\nname = "${name}"\n[metadata]\nproof_status = "proven"\n`,
      'instruction.md': options.input ?? unseen,
      'solution/solve.sh': unseen,
      'environment/Dockerfile': unseen,
      'tests/test.sh': options.test ?? unseen,
      'tests/metrics.json':
        options.metrics ??
        JSON.stringify({
          schema_version: 2,
          metrics: {
            total: {
              description: unseen,
              tests: ['check'],
              kind: 'gating',
              range: [0, 1],
              direction: 'higher_is_better',
            },
          },
        }),
    };
    const checksum = computeHarborTaskChecksum(
      new Map(Object.entries(files).map(([file, data]) => [file, hash(data)]))
    );
    checksums[name] = checksum;
    for (const [file, data] of Object.entries(files)) tree.set(root + 'tasks/' + name + '/' + file, data);
    if (options.proof !== 'missing')
      tree.set(
        root + 'envs/prod/proofs/' + name + '.json',
        JSON.stringify({
          schema_version: 1,
          task_repo: 'reports',
          task_slug: name.split('/')[1],
          task_checksum: options.proof === 'mismatch' ? hash('other') : checksum,
          proof_id: options.proof ?? 'proof-' + i,
          proven_at: options.provenAt ?? '2025-12-01T01:02:03Z',
          oracle_passed: true,
          nop_failed: options.proof !== 'failed',
        })
      );
  }
  const members = Object.keys(checksums)
    .map((name) => '- path: tasks/' + name + '\n')
    .join('');
  tree.set(root + suite, options.yaml ?? 'environment:\n  force_build: true\ntasks:\n' + members);
  if (options.profile) tree.set(root + suite.replace('.yaml', '.profile.yaml'), options.profile);
  if (options.config) tree.set('config/prod/client.json', options.config);
  if (options.accepted) tree.set(root + 'envs/prod/accepted.yaml', options.accepted);
  const manifest =
    [...tree.keys()]
      .sort()
      .map((name) => '100644 ' + hash(tree.get(name)!) + ' ' + name + '\n')
      .join('') + (options.extra ?? '');
  tree.set('INPUTS', manifest);
  return { digest: hash(manifest), tree, checksum: checksums[taskName], checksums };
}

type Call = {
  path: string;
  method: string;
  raw: boolean;
  payload?: { statement: string; parameters: { name: string; value: string }[] };
};
const ledger = (kind: string, checksum: string) => ({ kind, checksum });
const review = (checksum: string, label = 'hack_task', source = 'human', id = 'agent', rules = 'v1') => ({
  kind: 'review',
  checksum,
  id: hash(id),
  label,
  source,
  rules,
});
const proof = (checksum: string, kind: 'oracle' | 'nop') => ({
  kind,
  checksum,
  id: hash(kind),
  valid: true,
  reward: kind === 'oracle' ? 1 : 0,
  integrity: 1,
  scan: 'no_trajectory',
  rules: 'v1',
});
function evidence(...items: { checksum: string; kind: string; [key: string]: unknown }[]) {
  return items.map(({ checksum, ...item }) => [taskName, checksum, JSON.stringify(item), String(items.length)]);
}

function setup(current = snapshot(), prior: ReturnType<typeof snapshot>[] = []) {
  let obo = 0;
  let handler!: (req: Request, res: Response) => Promise<void>;
  const app: Partial<Application> = {};
  Object.defineProperty(app, 'get', {
    value: (url: string, fn: typeof handler) => {
      expect(url).toBe('/api/cc/benchmarks/suites/:id/versions');
      handler = fn;
    },
  });
  const asUser: AsUser = async (_req, fn) => {
    obo++;
    try {
      return await fn();
    } finally {
      obo--;
    }
  };
  registerStudioSuites(app as Application, asUser, env);
  // Guided launches bind each read separately, outside the library request.
  const sql = vi.fn<SqlRunner>((statement, params) =>
    asUser({} as Request, () => runSqlStatement(env.warehouse, statement, params))
  );
  const readBytes = vi.fn((path: string, limit: number) =>
    asUser({} as Request, () => readVolumeStreamBounded(path, limit))
  );
  const checks = { env, sql, suite, reviewed: current.digest };
  const state = {
    gateRows: null as string[][] | null,
    accepted: '',
    quarantine: Object.entries(current.checksums).map(([name, checksum], _, tasks) => [
      name,
      checksum,
      JSON.stringify({ kind: 'clear' }),
      String(tasks.length),
    ]),
    readinessSql: '',
    reviewFailure: '',
    blocked: '',
    drift: false,
    records: 0,
    release: hash('release'),
    user: 'someone@example.invalid',
  };
  const reads: string[] = [];
  request.mockReset().mockImplementation(({ path, method, payload, raw }: Call) => {
    if (!obo) throw new Error('Not OBO');
    reads.push(path);
    if (path.endsWith('/sql/statements') && method === 'POST' && payload) {
      const { statement } = payload;
      const params = new Map(payload.parameters.map(({ name, value }) => [name, value]));
      if (state.reviewFailure && statement.includes('FROM IDENTIFIER(:reviews)')) throw new Error(state.reviewFailure);
      if (state.blocked && statement.includes(state.blocked)) throw new Error(unseen);
      const success = (data_array: (string | null)[][]) => ({ status: { state: 'SUCCEEDED' }, result: { data_array } });
      if (statement === 'SELECT current_user()') return success([[state.user]]);
      if (statement.includes('IDENTIFIER(:approvals)')) return success(prior.map((p) => [p.digest, current.digest]));
      if (
        statement.includes('IDENTIFIER(:quarantine)') &&
        params.get('tasks') === JSON.stringify(current.checksums) &&
        (params.get('reviews') === 'kit.cap_evals.integrity_review' ||
          (!params.has('reviews') && statement.includes('WHERE false) empty_reviews'))) &&
        params.get('trials') === 'kit.cap_evals.harbor_trials' &&
        params.get('integrity') === 'kit.cap_evals.harbor_integrity' &&
        params.get('quarantine') === 'kit.cap_evals.harbor_task_quarantine'
      ) {
        state.readinessSql = statement;
        return success(state.quarantine);
      }
      if (statement.includes('IDENTIFIER(:gates)') && params.get('suite') === suite) {
        state.accepted = params.get('accepted') ?? '';
        const keys = JSON.parse(params.get('digests')!) as string[];
        return success(state.gateRows ?? keys.map((key) => [key, '0', '', '0']));
      }
    }
    if (path === '/api/2.0/workspace/export' && method === 'GET') {
      state.records++;
      const install = {
        status: 'finished',
        environment: 'prod',
        release: state.release,
        inputs_digest: state.drift && state.records > 1 ? hash('changed') : current.digest,
      };
      return { content: Buffer.from(JSON.stringify(install)).toString('base64') };
    }
    if (path.startsWith(inbox) && raw && method === 'GET') {
      const [digest, ...rel] = path.slice(inbox.length).split('/');
      const text = [current, ...prior].find((s) => s.digest === digest)?.tree.get(rel.join('/'));
      if (text !== undefined) return { contents: Buffer.from(text) };
    }
    throw new Error(unseen);
  });
  async function get(id = 'charges', query: Record<string, string> = {}) {
    let code = 200;
    let body!: StudioSuiteVersions;
    const res: Partial<Response> = {};
    res.set = () => res as Response;
    res.status = (n) => {
      code = n;
      return res as Response;
    };
    res.json = (obj: StudioSuiteVersions) => {
      body = obj;
      return res as Response;
    };
    const req: Partial<Request> = { params: { id }, query };
    await handler(req as Request, res as Response);
    expect(JSON.stringify(body)).not.toContain(unseen);
    return { code, body };
  }
  return { get, state, reads, checks, readBytes, asUser };
}

it('loads the selected benchmark for chat only as its original caller and installed version', async () => {
  const { get, state, reads, asUser } = setup();
  const { body } = await get();
  const ref = {
    suiteName: body.suiteName,
    suiteUid: body.suiteUid,
    reviewDigest: body.reviewDigest,
    versionDigest: body.versions[0].versionDigest,
  };
  const fetchSelection = (change: Partial<typeof ref> = {}) =>
    asUser({} as Request, () => readReviewedSuite(env, { ...ref, ...change }));
  reads.length = 0;
  const selected = await fetchSelection();
  expect(selected).toMatchObject({
    name: 'charges',
    version: ref.versionDigest,
    cases: ['reports/total'],
    checks: [{ metricName: 'total', kind: 'gating' }],
  });
  expect(JSON.stringify(selected)).not.toContain(unseen);
  expect(reads.some((path) => /solution|instruction|test\.sh|Dockerfile/.test(path))).toBe(false);
  await expect(fetchSelection({ suiteName: 'another' })).rejects.toThrow();
  await expect(fetchSelection({ versionDigest: hash('stale') })).rejects.toThrow();
  await expect(fetchSelection({ reviewDigest: hash('stale') })).rejects.toThrow();
  state.quarantine[0][2] = JSON.stringify({ kind: 'quarantined' });
  await expect(fetchSelection()).rejects.toThrow();
  state.quarantine[0][2] = JSON.stringify({ kind: 'clear' });
  state.user = 'different@example.invalid';
  await expect(fetchSelection()).rejects.toThrow();
});

it('binds install, task bytes, metrics, proofs and comparisons while keeping payloads out of the response', async () => {
  const current = snapshot({ accepted: '- run_id: job-1\n  accepted_on: "2026-12-01"\n  reason: Reviewed\n' });
  const old = snapshot({ test: 'previous grader' });
  const { get, state, reads } = setup(current, [snapshot({ proof: 'renewed' }), old]);
  state.gateRows = [
    [hash(current.checksum), '3', '2026-12-01 00:01:02', '1'],
    [hash(old.checksum), '0', '', '0'],
  ];
  const { body, code } = await get();
  expect(code).toBe(200);
  expect(state.accepted).toBe('["job-1"]');
  expect(body).toMatchObject({ suiteName: 'charges', suitePath: suite, partialHistory: false, readiness: 'ready' });
  expect(body.versions).toHaveLength(2);
  const [installed, previous] = body.versions;
  expect(installed).toMatchObject({
    inputsDigest: current.digest,
    current: true,
    taskVersions: [{ path: task, checksum: current.checksum, proof: 'matched', proofId: 'proof-1' }],
    metrics: [{ metricName: 'total', kind: 'gating' }],
    suiteDigest: hash(current.checksum),
    results: { count: 3, accepted: true },
  });
  expect(previous).toMatchObject({ inputsDigest: old.digest, current: false, results: { count: 0, accepted: false } });
  expect(previous.metricsDigest).toEqual(installed.metricsDigest);
  expect(previous.graderDigest).not.toEqual(installed.graderDigest);
  expect(reads.some((path) => /solution|instruction|test\.sh|Dockerfile/.test(path))).toBe(false);
  expect(state.records).toBe(2);
  reads.length = 0;
  const result = await get('charges', { uid: body.suiteUid, review: body.reviewDigest });
  expect(result.body.versions).toHaveLength(1);
  expect(reads.some((path) => path.includes(old.digest))).toBe(false);
});

it('separates content from build settings, agent configuration, renewed receipts and YAML formatting', async () => {
  const profile = 'anchors: []\nmargin: 0.1\n';
  const current = snapshot({ profile });
  const settings = snapshot({
    config: '{"model":"other"}',
    proof: 'renewed',
    profile: 'margin: 0.1\nanchors: []\n',
    yaml: 'tasks:\n  - path: tasks/reports/total\nenvironment:\n  force_build: false\n',
  });
  const scoring = snapshot({ profile: 'anchors: []\nmargin: 0.2\n' });
  const inputs = snapshot({ profile, input: 'different' });
  const metrics = snapshot({ profile, metrics: '{"total":{"description":"New measure","tests":["check"]}}' });
  const { body } = await setup(current, [settings, scoring, inputs, metrics]).get();
  expect(body.versions.map((v) => v.inputsDigest)).toEqual([
    current.digest,
    scoring.digest,
    inputs.digest,
    metrics.digest,
  ]);
  const [first, rescored, changed, revised] = body.versions;
  expect(rescored.suiteDigest).toEqual(first.suiteDigest);
  expect(rescored.results).toBeNull();
  expect(first.results).toBeNull();
  expect(changed.suiteDigest).not.toEqual(first.suiteDigest);
  expect(revised.metricsDigest).not.toEqual(first.metricsDigest);
  const other = (await setup(settings).get()).body;
  expect(other.suiteUid).toBe(body.suiteUid);
  expect(other.versions[0].versionDigest).toBe(first.versionDigest);
  expect(other.reviewDigest).not.toBe(body.reviewDigest);
});

it('preserves work type priority when more than one pattern can match a case', async () => {
  const a = '  reports: {weight: 1, tasks: ["reports/*"]}\n';
  const b = '  other: {weight: 2, tasks: ["*"]}\n';
  const { body } = await setup(snapshot({ profile: 'work_types:\n' + a + b }), [
    snapshot({ profile: 'work_types:\n' + b + a }),
  ]).get();
  expect(body.versions).toHaveLength(2);
  expect(body.versions[0].profileDigest).not.toBe(body.versions[1].profileDigest);
});

it('does not manufacture zero matches or acceptance from incomplete or inconsistent history', async () => {
  const current = snapshot();
  const { get, state } = setup(current);
  state.gateRows = [];
  expect((await get()).body.versions[0].results).toBeNull();
  state.gateRows = [[hash(current.checksum), '1', '2025-12-01', '1']];
  expect((await get()).body.versions[0].results).toBeNull();
  const broken = setup(snapshot({ accepted: '- run_id: job-1\n' }));
  expect((await broken.get()).body.versions[0].results).toBeNull();
  expect(broken.state.accepted).toBe('');
});

it('rejects partial references and rechecks the caller and installed release even with identical inputs', async () => {
  const { get, state } = setup();
  const { body } = await get();
  const query = { uid: body.suiteUid, review: body.reviewDigest };
  expect((await get('charges', { uid: query.uid })).code).toBe(400);
  expect((await get('charges', { review: query.review })).code).toBe(400);
  state.user = 'another@example.invalid';
  expect((await get('charges', query)).code).toBe(409);
  state.user = body.scope.user;
  state.release = hash('new');
  expect((await get('charges', query)).code).toBe(409);
  state.user = '';
  expect((await get()).code).toBe(401);
});

it('rejects cross-installation references and arbitrary snapshot paths before reading', async () => {
  const { get, reads } = setup();
  expect((await get('../invalid')).code).toBe(400);
  expect((await get('charges', { inputs: hash('other') })).code).toBe(400);
  expect((await get('charges', { uid: hash('other') })).code).toBe(409);
  expect(reads).toEqual([]);
});

it.each(['missing', 'mismatch', 'failed'])('does not invent proof from a %s receipt', async (proof) => {
  const { get } = setup(snapshot({ proof }));
  const { body } = await get();
  expect(body.readiness).toBe('unproven');
  expect(body.versions[0].taskVersions[0]).toMatchObject({
    proofId: null,
    proof: proof === 'missing' ? 'missing' : 'mismatch',
  });
});

it.each(['2099-01-01T00:00:00Z', '2025-02-30T00:00:00Z'])('rejects an impossible proof date %s', async (provenAt) => {
  expect((await setup(snapshot({ provenAt })).get()).body.readiness).toBe('unproven');
});

it('blocks a receipt that conflicts with the adopted task metadata', async () => {
  const toml = '[task]\nname = "reports/total"\n[metadata]\nproof_status = "not_proven"\n';
  const { body } = await setup(snapshot({ toml })).get();
  expect(body.readiness).toBe('unproven');
  expect(body.versions[0].taskVersions[0].proofId).toBeNull();
});

it('rechecks human task decisions before opening even without a ledger event', async () => {
  const current = snapshot();
  const { get, state } = setup(current);
  const { body } = await get();
  expect(body.readiness).toBe('ready');
  const query = { uid: body.suiteUid, review: body.reviewDigest };
  const clear = ledger('clear', current.checksum);
  state.quarantine = evidence(clear, review(current.checksum, 'hack_task', 'rule'));
  expect((await get()).body.readiness).toBe('ready');
  state.quarantine = evidence(
    clear,
    review(current.checksum),
    review(current.checksum, 'not_hack'),
    proof(current.checksum, 'oracle'),
    proof(current.checksum, 'nop')
  );
  expect((await get('charges', query)).body.readiness).toBe('quarantined');
  expect((await get()).body.readiness).toBe('quarantined');
  for (const source of ['quarantine', 'reviews', 'trials', 'integrity']) {
    state.blocked = 'IDENTIFIER(:' + source + ')';
    expect((await get('charges', query)).body.readiness).toBe('unknown');
  }
});

it('rechecks live task decisions at guided cost review and confirmation with an unchanged installation', async () => {
  const current = snapshot();
  const { get, checks, state, readBytes } = setup(current);
  const { body } = await get();
  expect(body.readiness).toBe('ready');
  const digest = body.versions[0].inputsDigest;
  const verify = () => assertStudioSuiteReady(checks, digest, readBytes);
  const blocked = {
    status: 409,
    message: 'A task in this suite is quarantined. Reuse is paused.',
    code: 'GATEWAY_CONFIG_DRIFT',
  };
  const clear = ledger('clear', current.checksum);
  const librarySql = state.readinessSql;
  state.readinessSql = '';
  // The human finding arrived after selection, before the quarantine ledger caught up.
  state.quarantine = evidence(clear, review(current.checksum));
  await expect(verify()).rejects.toMatchObject(blocked);
  expect(state.readinessSql).toBe(librarySql);
  const prefix = `/Volumes/kit/cap_ops/inputs/prod/${digest}/`;
  expect(readBytes.mock.calls).toEqual([
    [prefix + 'INPUTS', 4 * 1024 * 1024],
    [prefix + root + suite, 128 * 1024],
    [prefix + root + task + '/task.toml', 128 * 1024],
    [prefix + root + task + '/tests/metrics.json', 4096],
    [prefix + root + records, 4096],
  ]);
  state.quarantine = evidence(clear);
  await expect(verify()).resolves.toBeUndefined();
  state.quarantine = evidence(ledger('quarantined', current.checksum));
  await expect(verify()).rejects.toMatchObject(blocked);
  expect(checks.sql).toHaveBeenCalledTimes(3);
  expect(state.records).toBe(2); // Only the library request read the install record.
});

it('checks 14 installed cases with the caller’s Files API reader and one quality query per pass', async () => {
  const current = snapshot({ taskCount: 14, profile: 'anchors: []\nmargin: 0.1\n' });
  const { checks, state, readBytes, reads } = setup(current);
  const verify = () => assertStudioSuiteReady(checks, current.digest, readBytes);
  await expect(verify()).resolves.toBeUndefined();
  expect(readBytes).toHaveBeenCalledTimes(45);
  expect(reads.filter((path) => path.startsWith(inbox))).toHaveLength(45);
  expect(checks.sql).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('IDENTIFIER(:quarantine)'),
    expect.objectContaining({ tasks: JSON.stringify(current.checksums) })
  );
  state.quarantine[13][2] = JSON.stringify({ kind: 'quarantined' });
  await expect(verify()).rejects.toMatchObject({
    status: 409,
    message: 'A task in this suite is quarantined. Reuse is paused.',
  });
  expect(checks.sql).toHaveBeenCalledTimes(2);
});

it('refuses an unavailable caller reader without falling back to SQL or ambient Files API access', async () => {
  const { checks, reads } = setup();
  const failed = vi.fn(() => Promise.reject(new Error('PERMISSION_DENIED ' + unseen)));
  await expect(assertStudioSuiteReady(checks, checks.reviewed, failed)).rejects.toMatchObject({
    status: 403,
    message: expect.not.stringContaining(unseen) as unknown,
    nextAction: expect.not.stringContaining(unseen) as unknown,
  });
  expect(failed).toHaveBeenCalledOnce();
  expect(checks.sql).not.toHaveBeenCalled();
  expect(reads).toEqual([]);
});

it('accepts a replacement only while both matching proof trials remain clear', async () => {
  const current = snapshot();
  const { checks, state, readBytes } = setup(current);
  const verify = () => assertStudioSuiteReady(checks, current.digest, readBytes);
  const prior = ledger('quarantined', hash('earlier task'));
  const lift = ledger('lifted', current.checksum);
  const oracle = proof(current.checksum, 'oracle');
  const nop = proof(current.checksum, 'nop');
  state.quarantine = evidence(prior, lift);
  await expect(verify()).rejects.toMatchObject({ status: 409 });
  state.quarantine = evidence(prior, lift, oracle, nop);
  await expect(verify()).resolves.toBeUndefined();
  state.quarantine = evidence(prior, lift, oracle, { ...nop, scan: 'hack' });
  await expect(verify()).rejects.toMatchObject({ status: 409 });
});

it('rejects a different digest, installation or noncanonical suite path before reading any metadata', async () => {
  const { checks, reads, readBytes } = setup();
  const digest = checks.reviewed;
  for (const suite of [
    'suites/example.yaml',
    'envs/dev/suites/charges.yaml',
    'envs/prod/suites/../charges.yaml',
    'envs/prod/suites/charges.profile.yaml',
  ]) {
    await expect(assertStudioSuiteReady({ ...checks, suite }, digest, readBytes)).rejects.toMatchObject({
      status: 409,
    });
  }
  await expect(assertStudioSuiteReady(checks, hash('changed'), readBytes)).rejects.toMatchObject({ status: 409 });
  await expect(assertStudioSuiteReady({ ...checks, reviewed: 'bad' }, 'bad', readBytes)).rejects.toMatchObject({
    status: 409,
  });
  expect(reads).toEqual([]);
});

it('refuses unproven, ambiguous or altered installed inputs before consulting quarantine', async () => {
  const changed = snapshot();
  changed.tree.set(root + suite, 'tasks: []');
  const corrupt = snapshot();
  corrupt.tree.set('INPUTS', unseen);
  for (const data of [
    changed,
    corrupt,
    snapshot({ proof: 'missing' }),
    snapshot({ proof: 'mismatch' }),
    snapshot({ profile: 'canaries:\n- reports/total\n' }),
  ]) {
    const { checks, state, readBytes } = setup(data);
    await expect(assertStudioSuiteReady(checks, data.digest, readBytes)).rejects.toMatchObject({ status: 409 });
    expect(state.readinessSql).toBe('');
  }
});

it('allows only the optional review dataset to be absent and refuses unavailable quality without leaking details', async () => {
  const { checks, state, readBytes } = setup();
  const verify = () => assertStudioSuiteReady(checks, checks.reviewed, readBytes);
  state.reviewFailure = '[TABLE_OR_VIEW_NOT_FOUND] The table or view kit.cap_evals.integrity_review cannot be found.';
  await expect(verify()).resolves.toBeUndefined();
  state.quarantine = [];
  await expect(verify()).rejects.toMatchObject({ status: 409 });
  for (const [reason, status] of [
    ['PERMISSION_DENIED', 403],
    ['Timeout', 503],
  ] as const) {
    state.reviewFailure = reason + ' ' + unseen;
    await expect(verify()).rejects.toMatchObject({
      status,
      code: 'GATEWAY_CONFIG_DRIFT',
      message: expect.not.stringContaining(unseen) as unknown,
      nextAction: expect.not.stringContaining(unseen) as unknown,
    });
  }
});

it('uses live matching proof for a replacement, regardless of a prior lift', async () => {
  const current = snapshot();
  const { get, state } = setup(current);
  const old = hash('broken');
  const q = ledger('quarantined', old);
  const lift = ledger('lifted', current.checksum);
  const oracle = proof(current.checksum, 'oracle');
  const nop = proof(current.checksum, 'nop');
  state.quarantine = evidence(q, lift);
  expect((await get()).body.readiness).toBe('quarantined');
  state.quarantine = evidence(q, oracle, nop);
  expect((await get()).body.readiness).toBe('ready');
  state.quarantine = evidence(ledger('clear', current.checksum), review(old), oracle, nop);
  expect((await get()).body.readiness).toBe('ready');
  state.quarantine = evidence(ledger('quarantined', current.checksum), lift, oracle, nop);
  expect((await get()).body.readiness).toBe('quarantined');
  for (const trials of [
    [oracle],
    [nop],
    [{ ...oracle, valid: false }, nop],
    [oracle, { ...nop, valid: false }],
    [{ ...oracle, reward: 0 }, nop],
    [oracle, { ...nop, reward: 1 }],
    [{ ...oracle, integrity: 0 }, nop],
    [oracle, { ...nop, integrity: 0 }],
  ]) {
    state.quarantine = evidence(q, lift, ...trials);
    expect((await get()).body.readiness).toBe('quarantined');
  }
  for (const bad of [
    { ...oracle, checksum: old },
    { ...oracle, id: nop.id },
    { ...oracle, scan: undefined },
    { ...oracle, integrity: undefined },
    { ...oracle, scan: 'invalid' },
  ]) {
    state.quarantine = evidence(q, lift, bad, nop);
    expect((await get()).body.readiness).toBe('unknown');
  }
});

it('only accepts exact human scanner clearance and refuses an uncleared or adjudicated hack on reopening', async () => {
  const current = snapshot();
  const { get, state } = setup(current);
  const q = ledger('quarantined', hash('old'));
  const oracle = proof(current.checksum, 'oracle');
  const nop = proof(current.checksum, 'nop');
  const hacked = { ...oracle, scan: 'hack' };
  const clear = review(current.checksum, 'not_hack', 'human', 'oracle');
  const rule = review(current.checksum, 'hack', 'rule', 'oracle');
  state.quarantine = evidence(q, hacked, nop, clear, rule);
  const { body } = await get();
  expect(body.readiness).toBe('ready');
  state.quarantine = evidence(q, oracle, nop, { ...clear, label: 'unsure' });
  expect((await get()).body.readiness).toBe('unknown');
  state.quarantine = evidence(q, hacked, nop, { ...clear, checksum: hash('other') });
  expect((await get()).body.readiness).toBe('unknown');
  for (const extra of [
    [hacked],
    [hacked, { ...clear, rules: 'older' }],
    [hacked, { ...clear, source: 'rule' }],
    [oracle, rule],
    [oracle, clear, { ...clear, label: 'hack_behavior' }],
    [{ ...oracle, integrity: 0 }, clear],
    [oracle, review(current.checksum, 'hack_sandbox', 'human', 'nop')],
  ]) {
    state.quarantine = evidence(q, nop, ...extra);
    expect((await get('charges', { uid: body.suiteUid, review: body.reviewDigest })).body.readiness).toBe(
      'quarantined'
    );
  }
});

it('bounds the live query and rejects incomplete, malformed and ambiguous evidence', async () => {
  const current = snapshot();
  const { get, state } = setup(current);
  await get();
  for (const fragment of [
    'integrity_verdict_v2.value',
    'integrity_verdict.value',
    'integrity_verdict_v2.answered_by',
    'integrity_verdict.answered_by',
    't.trial_id = a.tid',
    'r.checksum = t.task_checksum',
    'i.scanned_at DESC',
    "WHEN 'hack' THEN 2",
    "try_element_at(t.rewards, 'integrity')",
    'LIMIT 1001',
  ])
    expect(state.readinessSql).toContain(fragment);
  const clear = ledger('clear', current.checksum);
  for (const rows of [
    [],
    evidence(clear, review(current.checksum)).slice(0, 1),
    evidence(clear, clear),
    evidence(clear, review('')),
    evidence(clear, review(current.checksum, 'unrecognized')),
    evidence(ledger('lifted', current.checksum)),
    evidence(clear, { ...review(current.checksum), id: null }),
    evidence(clear, ...Array.from({ length: 1000 }, () => review(current.checksum, 'not_hack'))),
  ]) {
    state.quarantine = rows;
    expect((await get()).body.readiness).toBe('unknown');
  }
});

it('rejects changed or malformed manifests, unlisted task references and mismatched names', async () => {
  const changed = snapshot();
  changed.tree.set(root + suite, 'tasks: []');
  const corrupt = snapshot();
  corrupt.tree.set('INPUTS', 'contents changed');
  for (const data of [
    changed,
    corrupt,
    snapshot({ yaml: 'tasks:\n- path: tasks/reports/../total\n' }),
    snapshot({ toml: '[task]\nname = "reports/other"\n' }),
    snapshot({ extra: 'invalid line\n' }),
    snapshot({ metrics: '{"schema_version":2,"metrics":{"bad":{"kind":"other"}}}' }),
    snapshot({ metrics: '{"schema_version":2,"metrics":{"bad":{"kind":"gating","description":"missing tests"}}}' }),
    snapshot({ metrics: '{}' }),
    snapshot({ yaml: 'environment: {model: unknown}\ntasks:\n- path: tasks/reports/total\n' }),
  ]) {
    expect((await setup(data).get()).code).not.toBe(200);
  }
  const { get, state } = setup();
  state.drift = true;
  expect((await get()).code).toBe(409);
});

it('distinguishes unavailable history from zero matches and never guesses canary coverage', async () => {
  const { get, state } = setup(snapshot({ profile: 'canaries:\n- reports/total\n' }), [snapshot({ extra: 'bad\n' })]);
  const { body } = await get();
  expect(body.partialHistory).toBe(true);
  expect(body.versions[0]).toMatchObject({ current: true, suiteDigest: null, results: null });
  expect(body.readiness).toBe('unknown');
  state.blocked = 'IDENTIFIER(:gates)';
  const blocked = setup();
  blocked.state.blocked = state.blocked;
  expect((await blocked.get()).body.versions[0].results).toBeNull();
});

it('allows a fresh installation with no review dataset while enforcing quarantine and all other permissions', async () => {
  const current = snapshot();
  const { state, get } = setup(current);
  state.reviewFailure =
    '[TABLE_OR_VIEW_NOT_FOUND] The table or view `kit`.`cap_evals`.`integrity_review` cannot be found.';
  expect((await get()).body.readiness).toBe('ready');
  expect(state.readinessSql).toContain('WHERE false) empty_reviews');
  state.quarantine = evidence(ledger('quarantined', current.checksum));
  expect((await get()).body.readiness).toBe('quarantined');
  for (const reason of [
    '[TABLE_OR_VIEW_NOT_FOUND] The table or view kit.cap_evals.harbor_trials cannot be found.',
    'PERMISSION_DENIED reading kit.cap_evals.integrity_review',
    'Missing table',
    'Timed out',
  ]) {
    state.reviewFailure = reason;
    expect((await get()).body.readiness).toBe('unknown');
  }
});
