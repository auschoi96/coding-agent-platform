import { expect, it, vi } from 'vitest';
import { readerSource, reviewReaders, type ReaderSource } from '@app/server/studio-readers';
import { protectedMatrix } from './protected-reader-fixture';
import { VolumeReadError } from '@app/server/volume-stream';
import type { ReaderStudy } from '@app/shared/studio-readers';

const env = { workspaceId: '123456', warehouse: '0123456789abcdef', catalog: 'kit', target: 'prod' };
const missing = new VolumeReadError('missing_file', 404, '', '');
const summary = '/api/2.1/unity-catalog/metastore_summary';

it('projects only a confirmed universal owner before offering registration, never via the user client', async () => {
  const asUser = vi.fn();
  const service = vi.fn().mockResolvedValue({ owner: '  AcCoUnT UsErS\n', metastore_id: 'private-id' });
  const read = vi.fn<ReaderSource['read']>().mockRejectedValue(missing);
  const enabled = vi.fn<ReaderSource['enabled']>().mockResolvedValue(true);
  const source = readerSource({ ...env, kitFolder: '/kit' }, asUser, read, enabled, service);
  const input = study('codex');
  expect(await reviewReaders(env, { ...input, purpose_brief: null }, source)).toMatchObject({ state: 'unavailable' });
  expect(service).not.toHaveBeenCalled();
  expect(await reviewReaders(env, input, source)).toStrictEqual({
    studyId: 'orders',
    revision: 2,
    state: 'blocked',
    issue: 'metastore',
  });
  expect(service).toHaveBeenCalledExactlyOnceWith('GET', summary);
  expect(read).not.toHaveBeenCalled();
  expect(enabled).not.toHaveBeenCalled();
  for (const result of [
    null,
    {},
    { owner: 1 },
    { owner: 'account users team' },
    { owner: 'account  users' },
    { owner: 'private@example.invalid' },
    new Error('private failure'),
  ]) {
    if (result instanceof Error) service.mockRejectedValueOnce(result);
    else service.mockResolvedValueOnce(result);
    const review = await reviewReaders(env, input, source);
    expect(review.state).toBe('missing');
    expect(JSON.stringify(review)).not.toMatch(/private|metastore/);
  }
  expect(asUser).not.toHaveBeenCalled();
});

it('preserves active work, cleanup and the bound check receipt when broad authority is discovered', async () => {
  const lock = 'a'.repeat(64);
  const pair = 'b'.repeat(64);
  const studyInput = study('codex');
  studyInput.claims_matrix = protectedMatrix('envs/prod/suites/orders.yaml', 'accuracy');
  studyInput.study_lock_digest = lock;
  studyInput.arms_plan = {
    job_key: 'cap_harbor_codex',
    attempts: 1,
    arms: [{ name: 'modeled-data', reader_pair: pair }],
  };
  const record = { version: 1, revision: 2, pair, lock, seconds: 3 };
  const files = new Map<string, Buffer>();
  const dir = '/Volumes/kit/cap_ops/inputs/_studio_readers/prod/status/';
  const name = lock + '-' + pair + '.json';
  const service = vi.fn().mockResolvedValue({ owner: 'account users' });
  const source = readerSource(
    { ...env, kitFolder: '/kit' },
    vi.fn(),
    (path) => (files.has(path) ? Promise.resolve(files.get(path)!) : Promise.reject(missing)),
    vi.fn(),
    service
  );
  for (const state of ['preparing', 'checking', 'running', 'cleaning', 'attention']) {
    const status = { ...record, state, ...(state === 'attention' && { issue: 'cleanup' }) };
    files.set(dir + name, Buffer.from(JSON.stringify(status)));
    expect(await reviewReaders(env, studyInput, source)).toMatchObject({ state });
    files.delete(dir + name);
    files.set(dir + 'check-' + name, Buffer.from(JSON.stringify({ ...status, run: '77' })));
    expect(await reviewReaders(env, studyInput, source)).toMatchObject({ preflight: { state } });
  }
  expect(service).not.toHaveBeenCalled();
  files.set(
    '/Volumes/kit/cap_ops/inputs/_studio_readers/prod/profiles/orders.json',
    Buffer.from(
      JSON.stringify({
        version: 1,
        study_id: 'orders',
        workspace_id: env.workspaceId,
        warehouse_id: env.warehouse,
        suite: 'envs/prod/suites/orders.yaml',
        model: 'openai/kit.cap_gateway.coding_astra',
        expires_at: Math.floor(Date.now() / 1000) + 7200,
        minutes: 60,
        readers: ['left', 'right'].map((label, i) => ({
          label,
          tables: [label + '.sales.orders'],
          domain: 'tools',
          application_id: '12345678-1234-4321-8765-00000000000' + i,
        })),
        grading: { table_id: '12345678-1234-4321-8765-000000000003' },
        protected: ['private.sales.expected'],
      })
    )
  );
  for (const end of [
    { state: 'released' },
    { state: 'blocked', issue: 'definition' },
    { state: 'blocked', issue: 'metastore' },
  ]) {
    const preflight = { ...end, run: '77', seconds: 3 };
    files.set(dir + 'check-' + name, Buffer.from(JSON.stringify({ ...record, ...preflight })));
    expect(await reviewReaders(env, studyInput, source)).toStrictEqual({
      studyId: 'orders',
      revision: 2,
      state: 'blocked',
      issue: 'metastore',
      protectedGrading: true,
      broadMetastoreOwner: true,
      preflight,
    });
  }
  service.mockRejectedValueOnce(new Error('private'));
  files.delete('/Volumes/kit/cap_ops/inputs/_studio_readers/prod/profiles/orders.json');
  expect(await reviewReaders(env, studyInput, source)).toMatchObject({
    state: 'missing',
    preflight: { state: 'blocked', issue: 'metastore' },
  });
});

it('offers protected registration even with a broad owner without assigning a scope before enrollment', async () => {
  const input = study('codex');
  const matrix = protectedMatrix('envs/prod/suites/orders.yaml', 'accuracy');
  input.claims_matrix = { suite_name: matrix.suite_name, rows: matrix.rows };
  const source = readerSource(
    { ...env, kitFolder: '/kit' },
    vi.fn(),
    () => Promise.reject(missing),
    () => Promise.resolve(true),
    () => Promise.resolve({ owner: 'account users' })
  );
  const review = await reviewReaders(env, input, source);
  expect(review).toMatchObject({
    state: 'missing',
    protectedGrading: true,
    broadMetastoreOwner: true,
    registration: { suite: matrix.suite_name },
  });
  expect(review).not.toHaveProperty('restrictedSandbox');
});
function study(harness: 'codex' | 'claude-code'): ReaderStudy {
  return {
    study_id: 'orders',
    revision_num: 2,
    owner_user: 'owner@example.invalid',
    study_lock_digest: null,
    claims_matrix: null,
    arms_plan: null,
    value_card: null,
    purpose_brief: {
      summary: 'Compare original and modeled orders.',
      execution: { kind: 'data', verification: 'live_workspace', harness },
      citations: [],
      out_of_scope: [],
      pillars: [],
    },
  };
}

it.each(['suite', 'model', 'unchanged'])(
  'checks unsealed profile bindings before offering approval (%s)',
  async (test) => {
    const input = study('codex');
    input.claims_matrix = { suite_name: 'envs/prod/suites/orders.yaml', rows: [] };
    const profile = {
      version: 1,
      workspace_id: env.workspaceId,
      study_id: input.study_id,
      warehouse_id: env.warehouse,
      suite: test === 'suite' ? 'envs/prod/suites/other.yaml' : input.claims_matrix.suite_name,
      model: test === 'model' ? 'anthropic/kit.cap_gateway.coding_default' : 'openai/kit.cap_gateway.coding_astra',
      expires_at: Math.floor(Date.now() / 1000) + 36000,
      minutes: 60,
      readers: [
        { label: 'Original', tables: ['raw.current.sales'], temporary_group_id: '12', domain: 'tools' },
        { label: 'Modeled', tables: ['curated.current.orders'], temporary_group_id: '13', domain: 'tools' },
      ],
      protected: ['expected.hidden.answers'],
    };
    const read = vi.fn<ReaderSource['read']>().mockResolvedValue(Buffer.from(JSON.stringify(profile)));
    const enabled = vi.fn<ReaderSource['enabled']>().mockResolvedValue(true);
    const actual = await reviewReaders(env, input, { read, enabled });
    if (test === 'unchanged') {
      expect(actual.state).toBe('available');
      expect(actual.plan?.arms[0]?.reader_pair).toBe(actual.pair);
    } else {
      expect(actual).toEqual({ studyId: input.study_id, revision: 2, state: 'changed' });
      expect(enabled).not.toHaveBeenCalled();
    }
  }
);

it.each([
  ['codex', 'openai/kit.cap_gateway.coding_astra', true, 'enabled'],
  ['claude-code', 'anthropic/kit.cap_gateway.coding_default', false, 'not_enabled'],
  ['codex', 'openai/kit.cap_gateway.coding_astra', null, 'unverified'],
] as const)(
  'reports only the installed %s policy and preserves the request template (%s, %s)',
  async (harness, model, result, modelPolicy) => {
    const read = vi.fn<ReaderSource['read']>().mockRejectedValue(missing);
    const enabled = vi.fn<ReaderSource['enabled']>();
    if (result === null) enabled.mockRejectedValue(new Error('private policy details'));
    else enabled.mockResolvedValue(result);
    const input = study(harness);
    if (harness === 'claude-code') input.claims_matrix = { suite_name: 'envs/prod/suites/returns.yaml', rows: [] };
    expect(await reviewReaders(env, input, { read, enabled })).toEqual({
      studyId: 'orders',
      revision: 2,
      state: 'missing',
      modelPolicy,
      registration: {
        workspace: env.workspaceId,
        warehouse: env.warehouse,
        model,
        suite: input.claims_matrix?.suite_name ?? 'envs/prod/suites/orders.yaml',
      },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(
      '/Volumes/kit/cap_ops/inputs/_studio_readers/prod/profiles/orders.json',
      65536
    );
    expect(enabled).toHaveBeenCalledExactlyOnceWith(model);
  }
);

it('offers no registration or policy verdict for sealed, inaccessible or malformed enrollments', async () => {
  const read = vi
    .fn<ReaderSource['read']>()
    .mockRejectedValueOnce(missing)
    .mockRejectedValueOnce(new VolumeReadError('permission_denied', 403, 'private', ''))
    .mockResolvedValueOnce(Buffer.from('{}'));
  const enabled = vi.fn<ReaderSource['enabled']>();
  const input = study('codex');
  const ref = { studyId: 'orders', revision: 2 };
  expect(await reviewReaders(env, { ...input, study_lock_digest: 'd'.repeat(64) }, { read, enabled })).toEqual({
    ...ref,
    state: 'missing',
  });
  for (const state of ['inaccessible', 'malformed']) {
    expect(await reviewReaders(env, input, { read, enabled }), state).toEqual({ ...ref, state: 'unavailable' });
  }
  expect(enabled).not.toHaveBeenCalled();
});
