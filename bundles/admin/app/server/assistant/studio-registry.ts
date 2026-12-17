import type { StudioInventory } from '../../shared/studio-readiness';
import { mapWithConcurrency } from '../changes';
import { PLAIN_CATALOG_RE, type ApiCall } from '../install-record';

type Registry = NonNullable<StudioInventory['registry']>;
type Match = Registry['matches'][number];
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

// databricks/databricks-sdk-py/databricks/sdk/service/softwareartifacts.py@f0964407 (0.168.0)
// https://docs.databricks.com/api/software-artifacts/v1/list-software-artifact-versions.md
const ROOT = '/api/2.1/unity-catalog/software-artifacts';
const PAGE_SIZE = 50;
const MAX_PAGES = 2;
const MAX_ARTIFACTS = 4;
const MAX_MATCHES = 8;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TAG = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;

// Artifact Registry permits a subset of UC names. Validate the leaf before building any path.
function scopedArtifact(catalog: string, name: string): string | null {
  const prefix = catalog + '.cap_images.';
  if (!name.startsWith(prefix)) return null;
  const leaf = name.slice(prefix.length);
  return /^[a-z0-9](?:[a-z0-9_-]{0,122}[a-z0-9])?$/.test(leaf) && !/___|_-|-_/.test(leaf) ? leaf : null;
}

function version(name: string, row: unknown) {
  if (
    !object(row) ||
    'error_code' in row ||
    typeof row.digest !== 'string' ||
    !DIGEST.test(row.digest) ||
    row.name !== `software-artifacts/${name}/versions/${row.digest}`
  )
    return null;
  const details = row.image_acceleration_details;
  return { digest: row.digest, accelerated: object(details) && details.status === 'SUCCESS' };
}

// Always re-read the immutable version. Neither an alias nor a discovery result authorizes a pin.
export async function assertRegistryImage(apiCall: ApiCall, catalog: string, uri: string): Promise<void> {
  const invalid = () => new Error('Could not verify an accelerated, digest-pinned image in the installed registry.');
  if (typeof catalog !== 'string' || !PLAIN_CATALOG_RE.test(catalog) || typeof uri !== 'string') throw invalid();
  const [name, digest, extra] = uri.split('@', 3);
  if (extra !== undefined || !scopedArtifact(catalog, name) || !DIGEST.test(digest)) throw invalid();
  try {
    const checked = version(name, await apiCall('GET', `${ROOT}/${name}/versions/${digest}`));
    if (checked?.accelerated && checked.digest === digest) return;
  } catch {
    // Never surface registry errors or details about the caller's access.
  }
  throw invalid();
}

// Only the dedicated metadata reader may be used here, after the caller's OBO check.
// At most two schema pages and two pages for each of four relevant, distinct artifacts.
export async function discoverRegistryImages(
  apiCall: ApiCall | undefined,
  catalog: string,
  { assetScore, safe }: { assetScore: ((leaf: string) => number) | null; safe: (value: string) => boolean }
): Promise<Registry> {
  const unavailable: Registry = { state: 'unavailable', matches: [] };
  if (!apiCall || !assetScore || !PLAIN_CATALOG_RE.test(catalog) || !safe(catalog)) return unavailable;
  let partial = false;
  const list = async (name?: string) => {
    const path = name ? `${ROOT}/${name}/versions` : ROOT;
    const key = name ? 'software_artifact_versions' : 'software_artifacts';
    const query: Record<string, string> = { page_size: String(PAGE_SIZE) };
    if (!name) query.parent = `schemas/${catalog}.cap_images`;
    const rows: unknown[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      try {
        const response = await apiCall('GET', path, { ...query });
        if (!object(response) || 'error_code' in response) throw new Error();
        // Protobuf may omit a repeated field on an empty page.
        if (!(key in response) && Object.keys(response).some((k) => k !== 'next_page_token')) throw new Error();
        const items = key in response ? response[key] : [];
        if (!Array.isArray(items)) throw new Error();
        if (items.length > PAGE_SIZE) partial = true;
        const bounded: unknown[] = items.slice(0, PAGE_SIZE);
        rows.push(...bounded);
        const token = response.next_page_token;
        if (token === undefined || token === '') return rows;
        if (typeof token !== 'string' || token.length > 4096 || token === query.page_token) break;
        query.page_token = token;
      } catch {
        if (!name && page === 0) return null;
        break;
      }
    }
    partial = true;
    return rows;
  };

  const artifacts = await list();
  if (!artifacts) return unavailable;
  const candidates = new Map<string, number>();
  for (const row of artifacts) {
    const resource = object(row) ? row.name : null;
    const name =
      typeof resource === 'string' && resource.startsWith('software-artifacts/')
        ? resource.slice('software-artifacts/'.length)
        : '';
    const leaf = scopedArtifact(catalog, name);
    if (!leaf) {
      partial = true;
      continue;
    }
    const rank = assetScore(leaf);
    if (rank && safe(name)) candidates.set(name, rank);
  }

  const ranked = [...candidates].sort((a, b) => b[1] - a[1]);
  if (ranked.length > MAX_ARTIFACTS) partial = true;
  const groups = await mapWithConcurrency(ranked.slice(0, MAX_ARTIFACTS), 2, async ([name]) => {
    const matches = new Map<string, Match>();
    for (const row of (await list(name)) ?? []) {
      const checked = version(name, row);
      if (!checked || !object(row) || (row.tags !== undefined && !Array.isArray(row.tags))) {
        partial = true;
        continue;
      }
      const tags: unknown[] = row.tags ?? [];
      if (tags.length > 10) partial = true;
      for (const tag of tags.slice(0, 10)) {
        if (typeof tag !== 'string' || !TAG.test(tag) || tag.includes('..') || !safe(tag)) continue;
        matches.set(checked.digest + ':' + tag, { name, tag, ...checked });
        if (matches.size > MAX_MATCHES) return [...matches.values()];
      }
    }
    return [...matches.values()];
  });
  const matches = groups.flat();
  return {
    state: partial || matches.length > MAX_MATCHES ? 'partial' : 'checked',
    matches: matches.slice(0, MAX_MATCHES),
  };
}
