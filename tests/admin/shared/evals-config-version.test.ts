import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assignUniqueConfigVersionNames,
  buildConfigPopoverModel,
  buildConfigVersionMap,
  CONFIG_FINGERPRINT_FIELDS,
  diffConfigSnapshots,
  formatConfigVersionName,
  normalizeConfigSnapshot,
  type ConfigSnapshot,
  type ConfigVersionRow,
} from '@app/shared/evals-config-version';

const BASE_SNAPSHOT: ConfigSnapshot = {
  harness: 'claude-code',
  harness_version: '2.1.312',
  model: 'test_cat.cap_gateway.coding_sonnet_eval',
  configured_primary_model: 'claude-sonnet-5-5',
  reasoning_effort: '',
  skills: [],
  mcp_servers: [
    'system-ai-genie_one_mcp=https://example.cloud.databricks.com/ai-gateway/mcp-services/system.ai.genie_one_mcp',
  ],
  policy_digest: 'a'.repeat(16),
  variant: '',
  kit_commit: 'b'.repeat(40),
};

/** Test-only helper using node:crypto to mirror the SQL sha2(to_json(named_struct(...)), 256) value. */
function testSqlFingerprint(snapshot: ConfigSnapshot): string {
  return createHash('sha256')
    .update(JSON.stringify(normalizeConfigSnapshot(snapshot)), 'utf8')
    .digest('hex');
}

describe('evals-config-version (Head A)', () => {
  it('tracks all 10 fingerprint fields in diffConfigSnapshots and normalizes array order', () => {
    expect(CONFIG_FINGERPRINT_FIELDS).toHaveLength(10);

    const mutations: Record<(typeof CONFIG_FINGERPRINT_FIELDS)[number], Partial<ConfigSnapshot>> = {
      harness: { harness: 'codex' },
      harness_version: { harness_version: '2.1.313' },
      model: { model: 'test_cat.cap_gateway.coding_opus' },
      configured_primary_model: { configured_primary_model: 'claude-opus-5-5' },
      reasoning_effort: { reasoning_effort: 'high' },
      skills: { skills: ['example-skill@sha256:aaaa1111'] },
      mcp_servers: { mcp_servers: ['genie-one'] },
      policy_digest: { policy_digest: 'c'.repeat(16) },
      variant: { variant: 'arm:aa' },
      kit_commit: { kit_commit: '9'.repeat(40) },
    };

    for (const field of CONFIG_FINGERPRINT_FIELDS) {
      const mutated: ConfigSnapshot = { ...BASE_SNAPSHOT, ...mutations[field] };
      expect(diffConfigSnapshots(mutated, BASE_SNAPSHOT)).toEqual([field]);
    }

    const withTwoSkills: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      skills: ['b-skill@1.0', 'a-skill@1.0'],
      mcp_servers: ['mcp-b', 'mcp-a'],
    };
    const reordered: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      skills: ['a-skill@1.0', 'b-skill@1.0'],
      mcp_servers: ['mcp-a', 'mcp-b'],
    };
    expect(diffConfigSnapshots(reordered, withTwoSkills)).toEqual([]);
  });

  it('MF-3 guard: distinct fingerprints ALWAYS get distinct content-based names (sonnet-example vs plain sonnet baseline + collision suffix)', () => {
    // 1. job-1001 (plain Sonnet baseline, no skills)
    const plainSonnetBaseline: ConfigSnapshot = { ...BASE_SNAPSHOT };
    // 2. job-1002-sonnet-example (Sonnet + example-skill, arm:sonnet-example)
    const sonnetExample: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      skills: [`example-skill@sha256:${'a'.repeat(64)}`],
      variant: 'arm:sonnet-example',
    };
    // 3. Same visible fields as plainSonnetBaseline, but different kit_commit -> MUST still get distinct name via short hash suffix!
    const plainSonnetNewCommit: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      kit_commit: 'a'.repeat(40),
    };
    // 4. job-1002-opus-example
    const opusExample: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      model: 'test_cat.cap_gateway.coding_opus',
      configured_primary_model: 'claude-opus-5-5',
      skills: [`example-skill@sha256:${'a'.repeat(64)}`],
      variant: 'arm:opus-example',
    };

    expect(formatConfigVersionName(plainSonnetBaseline, { firstSeenDate: 'Dec 10' })).toBe(
      'Claude Code · claude-sonnet-5-5 · Dec 10'
    );
    expect(formatConfigVersionName(sonnetExample, { firstSeenDate: 'Dec 10' })).toBe(
      'Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill'
    );
    expect(formatConfigVersionName(opusExample, { firstSeenDate: 'Dec 10' })).toBe(
      'Claude Code · claude-opus-5-5 · Dec 10 + example-skill'
    );

    const fpPlain = testSqlFingerprint(plainSonnetBaseline);
    const fpExample = testSqlFingerprint(sonnetExample);
    const fpNewCommit = testSqlFingerprint(plainSonnetNewCommit);
    const fpOpus = testSqlFingerprint(opusExample);

    const uniqueNames = assignUniqueConfigVersionNames([
      { ...plainSonnetBaseline, config_fingerprint: fpPlain, first_seen_date: 'Dec 10' },
      { ...sonnetExample, config_fingerprint: fpExample, first_seen_date: 'Dec 10' },
      { ...plainSonnetNewCommit, config_fingerprint: fpNewCommit, first_seen_date: 'Dec 10' },
      { ...opusExample, config_fingerprint: fpOpus, first_seen_date: 'Dec 10' },
    ]);

    // Strict 1:1 invariant: 4 distinct fingerprints -> 4 distinct names.
    expect(uniqueNames.size).toBe(4);
    expect(new Set(uniqueNames.values()).size).toBe(4);
    expect(uniqueNames.get(fpExample)).toBe('Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill');
    expect(uniqueNames.get(fpPlain)).toBe(`Claude Code · claude-sonnet-5-5 · Dec 10 · #${fpPlain.slice(0, 6)}`);
    expect(uniqueNames.get(fpNewCommit)).toBe(`Claude Code · claude-sonnet-5-5 · Dec 10 · #${fpNewCommit.slice(0, 6)}`);
  });

  it('reads SQL config_fingerprint directly without re-hashing and builds 10-field popover model', () => {
    const baseFp = testSqlFingerprint(BASE_SNAPSHOT);
    const candSnapshot: ConfigSnapshot = {
      ...BASE_SNAPSHOT,
      reasoning_effort: 'high',
      skills: ['example-skill@sha256:aaaa1111'],
    };
    const candFp = testSqlFingerprint(candSnapshot);

    const refRow: ConfigVersionRow = {
      ...BASE_SNAPSHOT,
      run_id: 'job-1001',
      measurement_id: 'job-1001',
      is_reference: true,
      config_fingerprint: baseFp,
      first_seen_at: '2026-12-10T10:00:00Z',
      first_seen_date: 'Dec 10',
      measurement_count: 2,
      suite_digest: 'sha-suite-1',
      run_started_at: '2026-12-10T10:00:00Z',
      baseline_config_fingerprint: baseFp,
      diff_fields: [],
      config_version_name: 'Claude Code · claude-sonnet-5-5 · Dec 10',
    };
    const candRow: ConfigVersionRow = {
      ...candSnapshot,
      run_id: 'job-1001-sonnet-example',
      measurement_id: 'job-1001',
      is_reference: false,
      config_fingerprint: candFp,
      first_seen_at: '2026-12-10T10:00:00Z',
      first_seen_date: 'Dec 10',
      measurement_count: 2,
      suite_digest: 'sha-suite-1',
      run_started_at: '2026-12-10T10:00:00Z',
      baseline_config_fingerprint: baseFp,
      diff_fields: ['reasoning_effort', 'skills'],
      config_version_name: 'Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill, reasoning:high',
    };

    const byRun = buildConfigVersionMap([refRow, candRow]);
    expect(byRun.get('job-1001-sonnet-example')?.config_fingerprint).toBe(candFp);

    const popover = buildConfigPopoverModel(candRow, refRow);
    expect(popover.versionName).toBe('Claude Code · claude-sonnet-5-5 · Dec 10 + example-skill, reasoning:high');
    expect(popover.fingerprint).toBe(candFp);
    expect(popover.shortFingerprint).toBe(candFp.slice(0, 12));
    expect(popover.rows).toHaveLength(10);
    expect(popover.rows.filter((r) => r.differsFromBaseline).map((r) => r.field)).toEqual([
      'reasoning_effort',
      'skills',
    ]);
  });
});
