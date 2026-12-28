import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as install from '@app/server/install-record';
import { registerStudyRoutes, type StudyRoutesDeps } from '@app/server/studies';
import { VolumeReadError } from '@app/server/volume-stream';
import { canonicalJsonStringify, STUDY_SPECS_EXPLICIT_COLUMNS } from '@app/shared/study-types';
import { protectedMatrix } from './protected-reader-fixture';

const ci = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const trial = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const env = {
  catalog: 'kit',
  workspaceId: '123',
  warehouse: '0123456789abcdef',
  target: 'prod',
  kitFolder: '/Workspace/kit',
  workspaceUrl: 'https://example.invalid',
  probeAppId: 'probe',
  evalAppId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
};
const route = '/api/cc/studies/:id/reader-registration';
const user = 'Zoë.Owner@example.invalid';
const studyId = 'orders';
const revision = 3;
const run = '9007199254740993';
const now = 1800000000;
const path = '/Volumes/kit/cap_evals/study_config/reader-registration-' + run + '.json';
const enrolled = '/Volumes/kit/cap_ops/inputs/_studio_readers/prod/profiles/orders.json';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const profile = {
  version: 1,
  warehouse_id: env.warehouse,
  workspace_id: env.workspaceId,
  study_id: studyId,
  suite: 'envs/prod/suites/sales.yaml',
  model: 'openai/kit.cap_gateway.coding_astra',
  minutes: 60,
  expires_at: now + 86400,
  readers: [
    {
      label: 'First',
      application_id: '12345678-1234-4321-8765-000000000001',
      tables: ['original.sales.items'],
      domain: 'tools',
    },
    {
      label: 'Second',
      application_id: '12345678-1234-4321-8765-000000000002',
      tables: ['modeled.sales.items'],
      domain: 'tools',
    },
  ],
  protected: ['private.answers.key'],
};
const request = (changes = {}) => {
  const proposed = { ...profile, ...changes };
  return { run, revision, profile: proposed, profileDigest: sha(canonicalJsonStringify(proposed)) };
};
const upstream = new Error('private.answers.key ' + profile.readers[0].application_id);
const brief = (changes = {}) =>
  JSON.stringify({ execution: { kind: 'data', harness: 'codex', verification: 'live_workspace', ...changes } });

const markerPath = '/Volumes/kit/cap_ops/inputs/_studio_readers/prod/registration-open/' + run + '.json';
const bundlePath = '/Workspace/kit/.bundle/cap-evals/prod/state/resources.json';
const registrationKey = 'resources.jobs.cap_studio_reader_register';
const marker = {
  version: 1,
  workspace_id: env.workspaceId,
  catalog: env.catalog,
  env: env.target,
  warehouse_id: env.warehouse,
  job: '77',
  run,
  opened_at: now,
  expires_at: now + 150,
};
function encodedMarker(changes = {}) {
  const value = { ...marker, ...changes };
  return Buffer.from(JSON.stringify(value, Object.keys(value).sort()), 'utf8');
}

// Exercise the production policy reader with a synthetic installation and no external I/O.
function installation(
  files: Map<string, Buffer>,
  policy: 'enabled' | 'killed' | 'disabled' | 'unverified' | 'wrong-folder' | 'wrong-eval' | 'reused-principal'
) {
  const agents = [
    ['CODING_AGENT_CODEX', 'coding_astra'],
    ['CODING_AGENT_CLAUDE_CODE', 'coding_default'],
  ];
  const services = agents.map(([, service]) => service);
  const inputs = {
    'config/prod/coding-agent-config.json': JSON.stringify({
      enabled_agents: agents.map(([agent, service]) => ({ agent, config: { models: { model_services: [service] } } })),
    }),
    'config/prod/kill-switch.json': JSON.stringify({ killed_model_services: policy === 'killed' ? services : [] }),
    'config/prod/kit.yaml': [
      'catalog: "kit"',
      'workspace_id: "123"',
      'kit_folder: "' + (policy === 'wrong-folder' ? '/Workspace/other' : env.kitFolder) + '"',
      'ci_client_id: "' + ci + '"',
      'trial_client_id: "' + (policy === 'reused-principal' ? ci : trial) + '"',
      'eval_client_id: "' + (policy === 'wrong-eval' ? 'dddddddd-dddd-dddd-dddd-dddddddddddd' : env.evalAppId) + '"',
      'terraform:',
      '  model_service_users: []',
      '  study_reader_model_services: ' + JSON.stringify(policy === 'disabled' ? [] : services),
      '',
    ].join('\n'),
  };
  const manifest = Object.entries(inputs)
    .map(([name, value]) => '100644 ' + sha(value) + ' ' + name + '\n')
    .join('');
  const record = { status: 'finished', environment: 'prod', inputs_digest: sha(manifest), release: sha('release') };
  const root = '/Volumes/kit/cap_ops/inputs/prod/' + record.inputs_digest + '/';
  for (const [name, value] of Object.entries({ INPUTS: manifest, ...inputs }))
    files.set(root + name, Buffer.from(value));
  if (policy === 'unverified') files.set(root + 'INPUTS', Buffer.from('changed'));
  return { content: Buffer.from(JSON.stringify(record)).toString('base64') };
}

afterEach(() => vi.restoreAllMocks());

function fixture(policy: Parameters<typeof installation>[1] = 'enabled') {
  const row: Record<string, string> = {
    study_id: studyId,
    revision_num: String(revision),
    owner_user: user,
    status: 'draft',
    purpose_brief_json: brief(),
    claims_matrix_json: JSON.stringify({ suite_name: profile.suite, rows: [] }),
  };
  const state = {
    actor: user,
    admin: 'true',
    member: 'true',
    count: 1,
    fail: '',
    time: now * 1000,
    resources: undefined as string | undefined,
  };
  const files = new Map<string, Buffer>();
  const record = installation(files, policy);
  files.set(markerPath, encodedMarker());
  const deployment: Record<string, unknown> = {
    [registrationKey]: { __id__: marker.job },
    'resources.jobs.cap_studio_reader_access': { __id__: '79' },
  };
  const events: string[] = [];
  const afterAudit = vi.fn<() => void>();
  const beforeMarkerRead = vi.fn<() => void>();
  const context = new AsyncLocalStorage<Request>();
  const effects: string[] = [];
  const audited = new Set<string>();
  const obo = (step: string) => {
    if (!context.getStore()) effects.push('outside OBO');
    if (state.fail === step) throw upstream;
  };
  const api = vi.spyOn(install, 'databricksRequest').mockImplementation((method, url, query) => {
    obo('api');
    if (method !== 'GET' || url !== '/api/2.0/workspace/export' || query?.format !== 'SOURCE') throw upstream;
    if (query.path === bundlePath) {
      obo('bundle');
      events.push('deployment');
      const raw = state.resources ?? JSON.stringify({ state: deployment });
      return Promise.resolve({ content: Buffer.from(raw).toString('base64') });
    }
    if (query.path !== '/Workspace/kit/.cap-deploy/install.json') throw upstream;
    obo('install');
    return Promise.resolve(record);
  });
  const sql = vi.fn<install.SqlRunner>((statement, params) => {
    obo('sql');
    if (statement === 'SELECT current_user()') return Promise.resolve([[state.actor]]);
    if (statement.includes('is_account_group_member')) {
      expect(params).toEqual({ group: 'cap-approvers-123-prod' });
      return Promise.resolve([[state.member]]);
    }
    if (statement.includes("is_member('admins')")) {
      obo('admin');
      return Promise.resolve(params?.owner === sha(state.actor) ? [[state.admin]] : []);
    }
    if (statement.startsWith('INSERT INTO')) {
      obo('audit');
      if (!params?.digest || !statement.includes('WHERE NOT EXISTS')) throw new Error('Missing digest guard');
      if (!audited.has(params.digest)) effects.push('audit');
      audited.add(params.digest);
      events.push('audit');
      afterAudit();
      return Promise.resolve([]);
    }
    obo('study');
    expect(params).toEqual({ table: 'kit.cap_evals.study_specs_v1', study_id: studyId });
    expect(statement).toContain('ORDER BY revision_num DESC, created_at DESC LIMIT 2');
    return Promise.resolve(
      Array.from({ length: state.count }, () => STUDY_SPECS_EXPLICIT_COLUMNS.map((key) => row[key] ?? ''))
    );
  });
  const read = vi.fn<NonNullable<StudyRoutesDeps['readReaderFile']>>((name, limit) => {
    if (name === markerPath) {
      events.push('marker');
      obo('marker');
      if (state.fail === 'denied')
        return Promise.reject(new VolumeReadError('permission_denied', 403, upstream.message, ''));
      beforeMarkerRead();
    } else obo(name === path ? 'packet' : 'read');
    const bytes = files.get(name);
    if (!bytes) return Promise.reject(new VolumeReadError('missing_file', 404, upstream.message, ''));
    if (bytes.length > limit) return Promise.reject(new VolumeReadError('oversize', 413, upstream.message, ''));
    return Promise.resolve(bytes);
  });
  const put = vi.fn<NonNullable<StudyRoutesDeps['putVolumeFile']>>(({ volumePath, body }) => {
    obo('upload');
    if (files.has(volumePath)) throw upstream;
    effects.push('upload');
    events.push('upload');
    files.set(volumePath, body);
    return Promise.resolve();
  });
  const authenticate = vi.fn<(headers: Headers) => void>();
  const sp = vi.fn<install.ApiCall>(() => {
    if (context.getStore()) effects.push('service call inside OBO');
    return Promise.reject(upstream);
  });
  let handler!: (req: Request, res: Response) => Promise<void>;
  const app: Partial<Application> = { get: vi.fn() };
  Object.defineProperty(app, 'post', {
    value: (url: string, fn: typeof handler) => {
      if (url === route) handler = fn;
    },
  });
  registerStudyRoutes(app as Application, (req, fn) => context.run(req, fn), env, {
    oboRunSql: sql,
    registryApiCall: sp,
    readReaderFile: read,
    putVolumeFile: put,
    getAuthenticate: () => {
      obo('authenticate');
      return authenticate;
    },
    nowIso: () => new Date(state.time).toISOString(),
  });
  async function post(body: unknown = request(), csrf = '1', json = true, id = studyId) {
    const req: Partial<Request> = {
      params: { id },
      body,
      header: ((key: string) => (key.toLowerCase() === 'x-cap-request' ? csrf : undefined)) as Request['header'],
      is: ((type: string) => (json && type === 'application/json' ? type : false)) as Request['is'],
    };
    const status = vi.fn().mockReturnThis();
    const response = vi.fn<(value: unknown) => void>();
    const setHeader = vi.fn();
    const res: Partial<Response> = {
      status,
      setHeader,
      json(value) {
        response(value);
        return res as Response;
      },
    };
    await handler(req as Request, res as Response);
    expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(effects).not.toContain('outside OBO');
    expect(effects).not.toContain('service call inside OBO');
    for (const call of sp.mock.calls) expect(call).toEqual(['GET', '/api/2.1/unity-catalog/metastore_summary']);
    expect(api.mock.calls.every(([method, url]) => method === 'GET' && url === '/api/2.0/workspace/export')).toBe(true);
    const result = response.mock.calls[0][0];
    expect(JSON.stringify(result)).not.toMatch(
      /private|\.sales\.|First|Second|application_id|12345678-|Volumes|@example/i
    );
    return { status: status.mock.calls[0][0] as number, body: result };
  }
  return {
    row,
    sp,
    state,
    post,
    read,
    put,
    api,
    files,
    effects,
    sql,
    audited,
    authenticate,
    deployment,
    events,
    afterAudit,
    beforeMarkerRead,
  };
}

describe('existing reader registration', () => {
  it.each([
    { version: 2 },
    { version: true },
    { workspace_id: '124' },
    { workspace_id: 123 },
    { catalog: 'other' },
    { env: 'dev' },
    { warehouse_id: '0000000000000000' },
    { job: '79' },
    { job: 77 },
    { job: '077' },
    { run: '9007199254740992' },
    { run: Number(run) },
    { opened_at: now + 1, expires_at: now + 151 },
    { opened_at: now - 150, expires_at: now },
    { opened_at: now - 151, expires_at: now - 1 },
    { opened_at: now - 0.5, expires_at: now + 149.5 },
    { opened_at: String(now) },
    { expires_at: String(now + 150) },
    { expires_at: now + 149 },
    { expires_at: now + 151 },
    { expires_at: undefined },
    { opened_at: undefined },
    { actor: user },
    { extra: 'private' },
  ])('refuses incorrect marker fields or time window %j before audit', async (change) => {
    const f = fixture();
    f.files.set(markerPath, encodedMarker(change));
    expect((await f.post()).status).toBe(409);
    expect(f.effects).toEqual([]);
    expect(f.put).not.toHaveBeenCalled();
  });

  it('rejects missing, malformed, duplicate-key, oversized and noncanonical marker bytes', async () => {
    const f = fixture();
    const raw = encodedMarker().toString('utf8');
    for (const bad of [
      undefined,
      Buffer.from(''),
      Buffer.from('null'),
      Buffer.from('{'),
      Buffer.from([0xff]),
      Buffer.from(JSON.stringify(marker)),
      Buffer.from(raw + '\n'),
      Buffer.from('\ufeff' + raw),
      Buffer.from(raw.replace('"version":1', '"version":1.0')),
      Buffer.from(raw.replace('"job":', '"job":"79","job":')),
      Buffer.alloc(1025),
    ]) {
      if (bad) f.files.set(markerPath, bad);
      else f.files.delete(markerPath);
      expect((await f.post()).status).toBe(409);
    }
    expect(f.effects).toEqual([]);
    expect(f.put).not.toHaveBeenCalled();
  });

  it('accepts multiline deployment descriptions and still protects registration fields', async () => {
    const f = fixture();
    f.deployment['resources.jobs.other'] = { settings: { description: 'First line\nSecond line' } };
    expect((await f.post()).status).toBe(200);
    for (const field of ['id', 'key', 'bidi']) {
      const bad = fixture();
      if (field === 'id') bad.deployment[registrationKey] = { __id__: marker.job + '\n' };
      else if (field === 'key') bad.deployment['unrelated\nkey'] = {};
      else bad.deployment['resources.jobs.unrelated'] = { description: 'invalid\u202E' };
      expect((await bad.post()).status).toBe(409);
      expect(bad.effects).toHaveLength(0);
    }
  });

  it('requires the exact deployed registration resource and an unambiguous decimal Job ID', async () => {
    const f = fixture();
    for (const bad of [
      undefined,
      {},
      { id: '77' },
      { __id__: '78' },
      { __id__: '077' },
      { __id__: -1 },
      { __id__: Number(run) },
      { __id__: '1/2' },
      { __id__: true },
    ]) {
      f.deployment[registrationKey] = bad;
      expect((await f.post()).status).toBe(409);
    }
    f.state.resources = '{"state":{"' + registrationKey + '":{"__id__":"79","__id__":"77"}}}';
    expect((await f.post()).status).toBe(409);
    expect(f.effects).toEqual([]);
  });

  it('accepts the last live millisecond and keeps large IDs exact', async () => {
    const f = fixture();
    const job = '9007199254740995';
    f.deployment[registrationKey] = { __id__: job };
    f.files.set(markerPath, encodedMarker({ job }));
    f.state.time += 149999;
    expect((await f.post()).status).toBe(200);
    expect(f.effects).toEqual(['audit', 'upload']);
  });

  it('rejects a deployment binding both reader Jobs to the same ID', async () => {
    const f = fixture();
    f.deployment['resources.jobs.cap_studio_reader_access'] = { __id__: Number(marker.job) };
    expect((await f.post()).status).toBe(409);
    expect(f.effects).toEqual([]);
  });

  it('fails closed on a denied OBO marker read without a Jobs call or service principal fallback', async () => {
    const f = fixture();
    f.state.fail = 'denied';
    expect((await f.post()).status).toBe(409);
    expect(f.events).toEqual(['deployment', 'marker']);
    expect(f.effects).toEqual([]);
    expect(f.put).not.toHaveBeenCalled();
  });

  it('checks the time after reading the marker, before the audit', async () => {
    const f = fixture();
    f.beforeMarkerRead.mockImplementationOnce(() => {
      f.state.time += 150000;
    });
    expect((await f.post()).status).toBe(409);
    expect(f.effects).toEqual([]);
  });

  it.each(['expired', 'removed', 'changed', 'denied', 'redeployed', 'clock moved back'])(
    'withholds the packet when the window changes during audit (%s)',
    async (reason) => {
      const f = fixture();
      f.afterAudit.mockImplementationOnce(() => {
        if (reason === 'removed') f.files.delete(markerPath);
        if (reason === 'changed') f.files.set(markerPath, encodedMarker({ opened_at: now - 1, expires_at: now + 149 }));
        if (reason === 'denied') f.state.fail = 'denied';
        if (reason === 'redeployed') f.deployment[registrationKey] = { __id__: '88' };
        if (reason === 'clock moved back') f.state.time -= 1;
        if (reason === 'expired')
          f.beforeMarkerRead.mockImplementationOnce(() => {
            f.state.time += 150000;
          });
      });
      expect((await f.post()).status).toBe(409);
      expect(f.events).toEqual(['deployment', 'marker', 'audit', 'deployment', 'marker']);
      expect(f.effects).toEqual(['audit']);
      expect(f.put).not.toHaveBeenCalled();
    }
  );

  it('a valid window cannot replace the signed-in administrator and approver checks', async () => {
    const f = fixture();
    f.state.admin = 'false';
    expect((await f.post()).status).toBe(403);
    f.state.admin = 'true';
    f.state.member = 'false';
    expect((await f.post()).status).toBe(403);
    expect(f.api).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.effects).toEqual([]);
  });

  it('blocks registration before profile or operator activity and checks only after authorization', async () => {
    const f = fixture();
    const owner = f.row.owner_user;
    f.row.owner_user = 'different';
    expect((await f.post()).status).toBe(403);
    expect(f.sp).not.toHaveBeenCalled();
    f.row.owner_user = owner;
    f.sp.mockResolvedValue({ owner: ' ACCOUNT USERS ', name: 'private' });
    const blocked = await f.post();
    expect(blocked.status).toBe(409);
    expect(blocked.body).toHaveProperty('error', expect.stringMatching(/restricted execution path/));
    expect(f.sp).toHaveBeenCalledTimes(1);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.api).not.toHaveBeenCalled();
    expect(f.effects).toEqual([]);
  });

  it('binds the exact operator, run and reviewed bytes to one metadata-only append followed by a create-only upload', async () => {
    const f = fixture();
    const { profileDigest } = request();
    expect(await f.post()).toStrictEqual({
      status: 200,
      body: { state: 'recorded', studyId, revision, run, profileDigest },
    });
    expect(f.effects).toEqual(['audit', 'upload']);
    expect(f.events).toEqual(['deployment', 'marker', 'audit', 'deployment', 'marker', 'upload']);
    expect(f.read).toHaveBeenCalledWith(markerPath, 1024);
    expect(f.files.get(markerPath)).toEqual(encodedMarker());
    expect(f.read).toHaveBeenCalledWith(enrolled, 65536);
    expect(f.files.has(enrolled)).toBe(false);
    // Check both wire digests independently of the app's canonical serializer.
    const keys = [
      'owner',
      'profile',
      'revision',
      'run',
      ...Object.keys(profile),
      ...Object.keys(profile.readers[0]),
    ].sort();
    expect(profileDigest).toBe(sha(JSON.stringify(profile, keys)));
    const packet = Buffer.from(JSON.stringify({ version: 1, run, revision, owner: sha(user), profile }, keys));
    expect(f.files.get(path)).toEqual(packet);
    expect(f.put).toHaveBeenCalledExactlyOnceWith({
      workspaceUrl: env.workspaceUrl,
      orgId: env.workspaceId,
      catalog: env.catalog,
      volumePath: path,
      body: packet,
      overwrite: false,
      principalKind: 'user',
      authenticate: f.authenticate,
    });
    const [statement, params] = f.sql.mock.calls[f.sql.mock.calls.length - 1];
    expect(params).toEqual({ table: 'kit.cap_obs.app_actions_v1', digest: sha(packet) });
    expect(statement.replace(/\s+/g, ' ')).toBe(
      'INSERT INTO IDENTIFIER(:table) (action_id, clicked_at, clicked_by, action_name, target_resource, params_sha256, params_summary, confirm_token_id, status) ' +
        "SELECT :digest, current_timestamp(), current_user(), 'register_studio_readers', 'studio-reader-registration', :digest, 'one reader registration', :digest, 'approved' " +
        "WHERE NOT EXISTS (SELECT 1 FROM IDENTIFIER(:table) WHERE action_name = 'register_studio_readers' AND action_id = :digest)"
    );
    expect(JSON.stringify(f.sql.mock.calls)).not.toMatch(/private|\.sales\.|12345678-|GRANT|REVOKE/);
  });

  it('binds synthetic name visibility to the protected question set and exact existing reader profile', async () => {
    const grading = { table_id: '12345678-1234-4321-8765-000000000003' };
    const payload = request({ grading, allow_synthetic_names: true });
    const f = fixture();
    expect((await f.post(payload)).status).toBe(409);
    const { rows } = protectedMatrix(profile.suite, 'orders');
    f.row.claims_matrix_json = JSON.stringify({ suite_name: profile.suite, rows });
    for (const invalid of [
      request({ allow_synthetic_names: true }),
      request({ grading, allow_synthetic_names: false }),
      request({ grading, allow_synthetic_names: 'true' }),
      { ...payload, profileDigest: request({ grading }).profileDigest },
    ])
      expect((await f.post(invalid)).status).toBe(400);
    expect(f.effects).toEqual([]);
    expect((await f.post(payload)).status).toBe(200);
    expect(f.files.get(path)).toEqual(
      Buffer.from(
        canonicalJsonStringify({
          version: 1,
          run,
          revision,
          owner: sha(user),
          profile: payload.profile,
        })
      )
    );
  });

  it.each([
    ['account users', true],
    ['narrow group', false],
    ['narrow group', true],
  ] as const)(
    'binds a restricted registration to the exact protected profile under %s (controlled query %s)',
    async (owner, controlled) => {
      const f = fixture();
      f.sp.mockResolvedValue({ owner });
      const grading = { table_id: '12345678-1234-4321-8765-000000000003' };
      const restricted = { grading, restricted_sandbox: true };
      const payload = request({ ...restricted, ...(controlled && { controlled_query: true }) });
      expect((await f.post(payload)).status).toBe(409);
      expect((await f.post(request({ grading }))).status).toBe(409);
      const { rows } = protectedMatrix(profile.suite, 'orders');
      f.row.claims_matrix_json = JSON.stringify({ suite_name: profile.suite, rows, measurement_mode: 'pilot' });
      expect((await f.post(payload)).status).toBe(409);
      f.row.claims_matrix_json = JSON.stringify({ suite_name: profile.suite, rows });
      expect((await f.post(request())).status).toBe(409);
      if (controlled) {
        f.row.arms_plan_json = JSON.stringify({ job_key: 'cap_harbor_codex', reasoning_effort: 'medium' });
        expect((await f.post(payload)).status).toBe(409);
        f.row.arms_plan_json = JSON.stringify({ job_key: 'cap_harbor_codex', reasoning_effort: 'high' });
      }
      for (const invalid of [
        request({ restricted_sandbox: true }),
        request({ grading: { table_id: '00000000-0000-0000-0000-000000000000' }, restricted_sandbox: true }),
        request({ grading, restrictedSandbox: true }),
        request({ grading, restricted_sandbox: false }),
        request({ grading, restricted_sandbox: 1 }),
        request({ grading, restricted_sandbox: 'true' }),
        request({ grading, restricted_sandbox: true, allow_synthetic_names: true }),
        request({ ...restricted, controlledQuery: true }),
        request({ ...restricted, controlled_query: false }),
        request({ ...restricted, controlled_query: 1 }),
        request({ ...restricted, controlled_query: 'true' }),
        request({ ...restricted, controlled_query: true, allow_synthetic_names: true }),
        request({
          ...restricted,
          controlled_query: true,
          readers: [
            profile.readers[0],
            {
              label: 'Second',
              temporary_group_id: '321',
              tables: ['modeled.sales.items'],
              domain: 'tools',
            },
          ],
        }),
        request({ ...restricted, controlled_query: true, model: 'anthropic/kit.cap_gateway.coding_default' }),
        request({ grading, controlled_query: true }),
        request({ restricted_sandbox: true, controlled_query: true }),
        {
          ...payload,
          profileDigest: request({ ...restricted, ...(!controlled && { controlled_query: true }) }).profileDigest,
        },
        { ...payload, profileDigest: request({ grading }).profileDigest },
      ])
        expect((await f.post(invalid)).status).toBe(400);
      if (owner === 'account users') {
        for (const legacy of [
          request({ grading }),
          request({ grading, allow_synthetic_names: true }),
          request(restricted),
        ]) {
          const result = await f.post(legacy);
          expect(result.status).toBe(409);
          expect(result.body).toHaveProperty('error', expect.stringMatching(/metastore/i));
        }
      }
      expect(f.effects).toEqual([]);
      const result = await f.post(payload);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        state: 'recorded',
        studyId,
        revision,
        run,
        profileDigest: payload.profileDigest,
        ...(controlled && { restrictedSandbox: true, controlledQuery: true }),
      });
      expect(f.files.get(path)).toEqual(
        Buffer.from(canonicalJsonStringify({ version: 1, run, revision, owner: sha(user), profile: payload.profile }))
      );
    }
  );

  it('accepts the matching Claude model on an unsealed locked card', async () => {
    const f = fixture();
    f.row.status = 'card_locked';
    f.row.purpose_brief_json = brief({ harness: 'claude-code' });
    const payload = request({ model: 'anthropic/kit.cap_gateway.coding_default', expires_at: now + 70 * 60 + 1 });
    f.row.value_card_json = JSON.stringify({ claims: [{ pre_registered_claim: 'safe' }] });
    f.row.arms_plan_json = JSON.stringify({ job_key: 'cap_harbor_regression', current_model: payload.profile.model });
    expect((await f.post(payload)).status).toBe(200);
    expect(f.effects).toEqual(['audit', 'upload']);
  });

  it('requires JSON, CSRF and an exact study slug before OBO access', async () => {
    const f = fixture();
    expect((await f.post(request(), '')).status).toBe(400);
    expect((await f.post(request(), '1', false)).status).toBe(400);
    expect((await f.post(request(), '1', true, ' orders')).status).toBe(400);
    expect(f.sql).not.toHaveBeenCalled();
  });

  it.each([
    { actor: '' },
    { actor: profile.readers[0].application_id },
    { actor: user.toLowerCase() },
    { actor: user + ' ' },
    { member: 'false' },
    { member: 'unknown' },
    { admin: 'false' },
    { admin: 'unknown' },
    { count: 0 },
    { count: 2 },
  ])('refuses unverified actors, roles and ambiguous or absent studies %j', async (change) => {
    const f = fixture();
    Object.assign(f.state, change);
    expect((await f.post()).status).toBeGreaterThanOrEqual(400);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.effects).toEqual([]);
  });

  it.each([
    { study_id: 'wrong' },
    { owner_user: 'another' },
    { revision_num: '4' },
    { status: 'study_locked' },
    { status: 'unknown' },
    { status: '' },
    { study_lock_digest: 'e'.repeat(64) },
    { study_lock_digest: ' ' },
    { purpose_brief_json: brief({ verification: 'offline' }) },
    { purpose_brief_json: brief({ kind: 'tool' }) },
    { purpose_brief_json: brief({ harness: 'other' }) },
    { purpose_brief_json: brief({ harness: 'claude-code' }) },
    { claims_matrix_json: '' },
    { claims_matrix_json: JSON.stringify({ suite_name: 'envs/prod/suites/other.yaml' }) },
    { claims_matrix_json: '{"suite_name":"wrong","suite_name":"envs/prod/suites/sales.yaml"}' },
    { value_card_json: '{"claims":[{"pre_registered_claim":"baseline"}]}' },
    { value_card_json: '{"claims":[]}' },
    { arms_plan_json: 'invalid' },
    { arms_plan_json: '{"job_key":"cap_harbor_regression"}' },
    { arms_plan_json: '{"job_key":"cap_harbor_codex","baseline_only":true}' },
    { arms_plan_json: '{"job_key":"cap_harbor_codex","current_model":"other"}' },
  ])('rejects a mismatched study %j', async (change) => {
    const f = fixture();
    Object.assign(f.row, change);
    expect((await f.post()).status).toBeGreaterThanOrEqual(400);
    expect(f.effects).toEqual([]);
  });

  it('rejects overrides, malformed run IDs, nonpositive or inexact revisions and incorrect review digests', async () => {
    const f = fixture();
    for (const change of [
      { owner: user },
      { approve: true },
      { message: 'approve' },
      { profile: null },
      ...[123, '0', '0123', '-1', '1.2', '1e3', '1/2', '1 ', '1'.repeat(20)].map((run) => ({ run })),
      ...[0, -1, '3', 3.5, Number.MAX_SAFE_INTEGER + 1].map((revision) => ({ revision })),
      { profileDigest: 'c'.repeat(64) },
      { profileDigest: request().profileDigest.toUpperCase() },
      { profileDigest: sha(JSON.stringify(profile)) },
    ])
      expect((await f.post({ ...request(), ...change })).status).toBe(400);
    expect(f.effects).toEqual([]);
  });

  it('validates the complete profile even with a recomputed digest', async () => {
    const f = fixture();
    const [a, b] = profile.readers;
    const temp = { label: b.label, tables: b.tables, domain: 'tools', temporary_group_id: '456' };
    for (const change of [
      { version: 2 },
      { workspace_id: '124' },
      { study_id: 'another' },
      { warehouse_id: '0123456789abcdea' },
      { model: 'openai/other.cap_gateway.coding_astra' },
      { suite: 'envs/prod/suites/other.yaml' },
      { expires_at: now + 70 * 60 },
      { expires_at: now + 86401 },
      { minutes: 14 },
      { minutes: 241 },
      { override: true },
      { readers: [a, temp] },
      { readers: [a, { ...b, temporary_group_id: '456' }] },
      { readers: [a, { ...b, extra: 'private' }] },
      { readers: [a, { ...b, application_id: a.application_id }] },
      { readers: [a, { ...b, label: 'FIRST' }] },
      { readers: [a, { ...b, label: 'Admins' }] },
      { readers: [a, { ...b, label: 'Second ' }] },
      { readers: [a, { ...b, tables: a.tables }] },
      { readers: [a, { ...b, tables: [...b.tables, ...b.tables] }] },
      { protected: [...profile.protected, ...profile.protected] },
      { protected: a.tables },
    ])
      expect((await f.post(request(change))).status).toBeGreaterThanOrEqual(400);
    expect(f.effects).toEqual([]);
  });

  it.each(['disabled', 'killed', 'unverified', 'wrong-folder', 'wrong-eval', 'reused-principal'] as const)(
    'requires the installed kit and model opt-in (%s)',
    async (policy) => {
      const f = fixture(policy);
      expect((await f.post()).status).toBe(409);
      expect(f.events).toEqual([]);
      expect(f.effects).toEqual([]);
    }
  );

  it('does not replace an existing or unreadable enrollment or a previously staged packet', async () => {
    const f = fixture();
    for (const [name, value] of [
      [enrolled, canonicalJsonStringify(profile)],
      [enrolled, '{}'],
      [path, 'other'],
    ]) {
      f.files.set(name, Buffer.from(value));
      expect((await f.post()).status).toBe(409);
      expect(f.files.get(name)?.toString()).toBe(value);
      f.files.delete(name);
    }
    expect(f.effects).toEqual([]);
  });

  it('serializes duplicate submissions and never replays an existing packet', async () => {
    const f = fixture();
    const results = await Promise.all([f.post(), f.post()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await f.post(request({ minutes: 30 }))).status).toBe(409);
    expect(f.effects).toEqual(['audit', 'upload']);
    expect(f.put).toHaveBeenCalledTimes(1);
    expect(f.sql.mock.calls.filter(([s]) => s.startsWith('INSERT'))).toHaveLength(1);
  });

  it.each([
    'sql',
    'admin',
    'study',
    'read',
    'install',
    'packet',
    'bundle',
    'marker',
    'audit',
    'authenticate',
    'upload',
  ])('stops at %s without disclosing upstream errors or claiming success', async (step) => {
    const f = fixture();
    f.state.fail = step;
    const response = await f.post();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body).not.toHaveProperty('state');
    expect(f.effects).toEqual(step === 'authenticate' || step === 'upload' ? ['audit'] : []);
    if (step !== 'upload') expect(f.put).not.toHaveBeenCalled();
    if (step === 'upload') {
      f.state.fail = '';
      expect((await f.post()).status).toBe(200);
      expect(f.effects).toEqual(['audit', 'upload']);
      expect(f.audited.size).toBe(1);
    }
  });
});
