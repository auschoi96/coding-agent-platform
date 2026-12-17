import { describe, expect, it, vi } from 'vitest';
import { assertRegistryImage, discoverRegistryImages } from '@app/server/assistant/studio-registry';
import type { ApiCall } from '@app/server/install-record';

const root = '/api/2.1/unity-catalog/software-artifacts';
const catalog = 'demo_kit';
const name = catalog + '.cap_images.example-sdk';
const resource = 'software-artifacts/' + name;
const versions = root + '/' + name + '/versions';
const digest = 'sha256:' + 'a'.repeat(64);
const other = 'sha256:' + 'b'.repeat(64);
const uri = name + '@' + digest;
const filters = {
  assetScore: (leaf: string) => (leaf === 'example-sdk' ? 2 : Number(leaf.startsWith('example-'))),
  safe: (value: string) => !value.includes('withheld'),
};
const artifacts = { software_artifacts: [{ name: resource }] };
const version = {
  name: resource + '/versions/' + digest,
  digest,
  tags: ['v1.2.3'],
  image_acceleration_details: { status: 'SUCCESS' },
};
const match = { name, tag: 'v1.2.3', digest, accelerated: true };
const discover = (api: ApiCall) => discoverRegistryImages(api, catalog, filters);

describe('registry discovery', () => {
  it('paginates both GET lists with opaque query tokens, preserving the parent and actual tags', async () => {
    const api = vi
      .fn<ApiCall>()
      .mockResolvedValueOnce({ next_page_token: 'schema+/=' })
      .mockResolvedValueOnce(artifacts)
      .mockResolvedValueOnce({
        software_artifact_versions: [version],
        next_page_token: 'versions+/=',
      })
      .mockResolvedValueOnce({
        software_artifact_versions: [
          version,
          {
            ...version,
            digest: other,
            name: resource + '/versions/' + other,
            tags: ['latest', 'v2'],
            image_acceleration_details: { status: 'UNSPECIFIED' },
          },
        ],
        next_page_token: '',
      });
    expect(await discover(api)).toEqual({
      state: 'checked',
      matches: [match, ...['latest', 'v2'].map((tag) => ({ name, tag, digest: other, accelerated: false }))],
    });
    const schema = { parent: 'schemas/demo_kit.cap_images', page_size: '50' };
    expect(api.mock.calls).toEqual([
      ['GET', root, schema],
      ['GET', root, { ...schema, page_token: 'schema+/=' }],
      ['GET', versions, { page_size: '50' }],
      ['GET', versions, { page_size: '50', page_token: 'versions+/=' }],
    ]);
  });

  it('never follows a foreign, malformed, unrelated or restricted resource', async () => {
    const api = vi.fn<ApiCall>().mockResolvedValueOnce({
      software_artifacts: [
        'other.cap_images.example-sdk',
        'demo_kit.other.example-sdk',
        name + '/versions',
        name + '.nested',
        name + '%2Fescape',
        name + '_-bad',
        name + '___bad',
        name + '-withheld',
        catalog + '.cap_images.other-sdk',
      ]
        .map((n) => ({ name: 'software-artifacts/' + n }))
        .concat([{ name }]),
    });
    expect(await discover(api)).toEqual({ state: 'partial', matches: [] });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('requires matching version identity, lowercase digest and safe real tags, never assumes acceleration', async () => {
    const api = vi
      .fn<ApiCall>()
      .mockResolvedValueOnce(artifacts)
      .mockResolvedValueOnce({
        software_artifact_versions: [
          { ...version, name: undefined },
          { ...version, name: version.name.replace('example-sdk', 'other') },
          { ...version, digest: other },
          { ...version, digest: digest.toUpperCase(), name: resource + '/versions/' + digest.toUpperCase() },
          { ...version, tags: 'latest' },
          { ...version, tags: [] },
          { ...version, tags: undefined },
          { ...version, tags: ['withheld', '../tag', 'x'.repeat(129), 1, '', null, '-bad', 'bad\n'] },
          { ...version, image_acceleration_details: undefined, status: 'SUCCESS' },
        ],
      });
    expect(await discover(api)).toEqual({ state: 'partial', matches: [{ ...match, accelerated: false }] });
  });

  it('distinguishes unavailable and empty metadata, keeping good pages when a later read fails', async () => {
    const api = vi
      .fn<ApiCall>()
      .mockRejectedValueOnce(new Error('private body'))
      .mockResolvedValueOnce({ software_artifacts: null })
      .mockResolvedValueOnce({ error_code: 'PERMISSION_DENIED' })
      .mockResolvedValueOnce({ software_artifacts: [] })
      .mockResolvedValueOnce(artifacts)
      .mockResolvedValueOnce({ software_artifact_versions: [version], next_page_token: 'more' })
      .mockRejectedValueOnce(new Error('private body'));
    for (let i = 0; i < 3; i++) expect(await discover(api)).toEqual({ state: 'unavailable', matches: [] });
    expect(await discover(api)).toEqual({ state: 'checked', matches: [] });
    expect(await discover(api)).toEqual({ state: 'partial', matches: [match] });
  });

  it('bounds pages, ranked distinct artifacts, tags and results even with repeated continuation tokens', async () => {
    const api = vi.fn<ApiCall>((_, path) => {
      if (path === root)
        return Promise.resolve({
          software_artifacts: [
            ...Array.from({ length: 10 }, (_, i) => ({ name: resource + '-' + i })),
            { name: resource },
          ],
          next_page_token: 'again',
        });
      return Promise.resolve({
        software_artifact_versions: [
          {
            ...version,
            name: path.slice('/api/2.1/unity-catalog/'.length) + '/' + digest,
            tags: Array.from({ length: 100 }, (_, i) => 'v' + i),
          },
        ],
        next_page_token: 'again',
      });
    });
    const result = await discover(api);
    expect(result.state).toBe('partial');
    expect(result.matches).toHaveLength(8);
    expect(result.matches[0]).toEqual({ ...match, tag: 'v0' });
    expect(api.mock.calls.length).toBeLessThanOrEqual(10);
    expect(new Set(api.mock.calls.map(([, path]) => path)).size).toBeLessThanOrEqual(5);
  });
});

describe('immutable registry image verification', () => {
  it('rechecks the exact digest with a single GET per invocation, independent of tags', async () => {
    const api = vi
      .fn<ApiCall>()
      .mockResolvedValueOnce({ ...version, tags: [] })
      .mockRejectedValueOnce(new Error('private body'));
    await expect(assertRegistryImage(api, catalog, uri)).resolves.toBeUndefined();
    await expect(assertRegistryImage(api, catalog, uri)).rejects.toThrow(/^Could not verify .*registry\.$/);
    expect(api.mock.calls).toEqual([
      ['GET', versions + '/' + digest],
      ['GET', versions + '/' + digest],
    ]);
  });

  it('rejects invalid names, mutable references and malformed digests before I/O', async () => {
    const api = vi.fn<ApiCall>();
    for (const invalid of [
      name + ':latest',
      name + ':v1@' + digest,
      uri + '@',
      uri + '\n',
      uri + '?x',
      uri.slice(0, -1),
      uri + '0',
      name + '@sha256:' + 'A'.repeat(64),
      name + '@sha256%3A' + 'a'.repeat(64),
      'other.cap_images.example-sdk@' + digest,
      uri.replace('cap_images', 'other'),
      ...['', '-foo', 'foo_', 'a_-b', 'a___b', 'a.b', 'a/b', 'a%2fb', 'Foo', 'a'.repeat(125)].map((leaf) =>
        uri.replace('example-sdk', leaf)
      ),
    ])
      await expect(assertRegistryImage(api, catalog, invalid)).rejects.toThrow('Could not verify');
    await expect(assertRegistryImage(api, '../invalid', '../invalid.cap_images.example@' + digest)).rejects.toThrow();
    expect(api).not.toHaveBeenCalled();
  });

  it('fails closed on missing evidence, cross-resource or digest mismatches and non-success statuses', async () => {
    for (const response of [
      null,
      {},
      { software_artifact_version: version },
      { ...version, error_code: 'PERMISSION_DENIED' },
      { ...version, name: undefined },
      { ...version, digest: undefined },
      { ...version, name: version.name.replace('example-sdk', 'other') },
      { ...version, digest: other },
      { ...version, name: resource + '/versions/' + other, digest: other },
      { ...version, image_acceleration_details: undefined, status: 'SUCCESS' },
      { ...version, image_acceleration_details: { status: 'UNSPECIFIED' } },
      { ...version, image_acceleration_details: { status: 'success' } },
    ]) {
      const api = vi.fn<ApiCall>().mockResolvedValue(response);
      await expect(assertRegistryImage(api, catalog, uri)).rejects.toThrow('Could not verify');
      expect(api).toHaveBeenCalledTimes(1);
    }
  });
});
