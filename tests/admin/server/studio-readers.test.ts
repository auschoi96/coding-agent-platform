import { expect, it, vi } from 'vitest';
import { reviewReaders, type ReaderSource } from '@app/server/studio-readers';
import { VolumeReadError } from '@app/server/volume-stream';
import type { ReaderStudy } from '@app/shared/studio-readers';

const env = { workspaceId: '123456', warehouse: '0123456789abcdef', catalog: 'kit', target: 'prod' };
const missing = new VolumeReadError('missing_file', 404, '', '');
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
