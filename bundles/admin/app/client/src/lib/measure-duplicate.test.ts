import { describe, expect, it } from 'vitest';
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import {
  buildRecentMeasurementRecords,
  detectOneTaskSuiteWarning,
  DUPLICATE_LOOKBACK_HOURS,
  findRecentMatchingRun,
  formatDuplicateAgeLabel,
  ONE_TASK_SUITE_WARNING_TEXT,
  type RecentMeasurementRecord,
} from './measure-duplicate';

const NOW_MS = Date.parse('2026-12-12T12:00:00Z');

function makeRecord(overrides: Partial<RecentMeasurementRecord> = {}): RecentMeasurementRecord {
  return {
    runId: 'job-9001-cand',
    measurementId: 'job-9001',
    suite: 'suites/calibrated.yaml',
    harness: 'claude-code',
    model: 'test_cat.cap_gateway.coding_opus',
    skills: ['skills/alpha/v1'],
    mcpServers: ['test_cat.mcp_tools.docs'],
    variant: 'arm:cand',
    verdict: 'better',
    normalizedVerdict: 'better',
    passAt1: 0.8,
    validTrials: 50,
    gatedAt: '2026-12-12T06:00:00Z',
    ...overrides,
  };
}

describe('measure-duplicate advisories', () => {
  it('matches identical (suite, harness, model, skills, mcp_servers) with provider-prefix and list normalization', () => {
    const older = makeRecord({
      runId: 'job-8001-cand',
      measurementId: 'job-8001',
      gatedAt: '2026-12-11T12:00:00Z',
    });
    const newer = makeRecord({
      runId: 'job-9001-cand',
      measurementId: 'job-9001',
      model: 'test_cat.cap_gateway.coding_opus',
      skills: ['skills/beta/v1', 'skills/alpha/v1'],
      mcpServers: ['test_cat.mcp_tools.uc', 'test_cat.mcp_tools.docs'],
      gatedAt: '2026-12-12T06:00:00Z',
    });

    const match = findRecentMatchingRun({
      suite: ' suites/calibrated.yaml ',
      jobKey: 'cap_harbor_regression',
      candidateModel: 'anthropic/test_cat.cap_gateway.coding_opus',
      candidateSkills: ['skills/alpha/v1', 'skills/beta/v1', 'skills/alpha/v1'],
      candidateMcpServers: ['test_cat.mcp_tools.docs', 'test_cat.mcp_tools.uc'],
      recentRuns: [older, newer],
      nowMs: NOW_MS,
    });

    expect(match).not.toBeNull();
    expect(match?.runId).toBe('job-9001-cand');
    expect(match?.ageLabel).toBe('6 hours ago');
    expect(match?.passSummary).toBe('80% pass@1 across 50 valid trials');
    expect(match?.openHref).toBe('/evals?run=job-9001-cand');
    expect(match?.compareHref).toBe('/evals?mode=compare&compare=job-9001%2Cjob-8001');
  });

  it('normalizes openai/ provider prefix for codex runs and omits compareHref when only 1 comparable run exists', () => {
    const onlyRun = makeRecord({
      runId: 'job-7001-codex',
      measurementId: 'job-7001',
      harness: 'codex',
      model: 'test_cat.cap_gateway.coding_codex',
      skills: [],
      mcpServers: [],
      gatedAt: '2026-12-12T11:35:00Z',
    });

    const match = findRecentMatchingRun({
      suite: 'suites/calibrated.yaml',
      jobKey: 'cap_harbor_codex',
      candidateModel: 'openai/test_cat.cap_gateway.coding_codex',
      candidateSkills: [],
      candidateMcpServers: [],
      recentRuns: [onlyRun],
      nowMs: NOW_MS,
    });

    expect(match).not.toBeNull();
    expect(match?.ageLabel).toBe('< 1 hour ago');
    expect(match?.compareHref).toBeNull();
  });

  it('returns null on different skill, mcp, model, suite, harness, > 7d age, shakedown mismatch, or broken/incomplete runs', () => {
    const base = makeRecord();
    const baseInput = {
      suite: 'suites/calibrated.yaml',
      jobKey: 'cap_harbor_regression' as const,
      candidateModel: 'anthropic/test_cat.cap_gateway.coding_opus',
      candidateSkills: ['skills/alpha/v1'],
      candidateMcpServers: ['test_cat.mcp_tools.docs'],
      nowMs: NOW_MS,
    };

    // Sanity: base matches
    expect(findRecentMatchingRun({ ...baseInput, recentRuns: [base] })).not.toBeNull();

    // Different skill
    expect(
      findRecentMatchingRun({ ...baseInput, candidateSkills: ['skills/other/v1'], recentRuns: [base] })
    ).toBeNull();

    // Different MCP server
    expect(
      findRecentMatchingRun({ ...baseInput, candidateMcpServers: ['test_cat.mcp_tools.other'], recentRuns: [base] })
    ).toBeNull();

    // Different model
    expect(
      findRecentMatchingRun({
        ...baseInput,
        candidateModel: 'anthropic/test_cat.cap_gateway.coding_default',
        recentRuns: [base],
      })
    ).toBeNull();

    // Different suite
    expect(findRecentMatchingRun({ ...baseInput, suite: 'suites/other.yaml', recentRuns: [base] })).toBeNull();

    // Different harness
    expect(findRecentMatchingRun({ ...baseInput, jobKey: 'cap_harbor_codex', recentRuns: [base] })).toBeNull();

    // Older than 7 days (169h > 168h)
    const tooOldIso = new Date(NOW_MS - (DUPLICATE_LOOKBACK_HOURS + 1) * 3_600_000).toISOString();
    expect(findRecentMatchingRun({ ...baseInput, recentRuns: [makeRecord({ gatedAt: tooOldIso })] })).toBeNull();

    // Incomplete or broken prior runs never trigger duplicate warning
    expect(
      findRecentMatchingRun({
        ...baseInput,
        recentRuns: [makeRecord({ verdict: 'incomplete', normalizedVerdict: 'incomplete' })],
      })
    ).toBeNull();
    expect(
      findRecentMatchingRun({
        ...baseInput,
        recentRuns: [makeRecord({ verdict: 'broken', normalizedVerdict: 'broken' })],
      })
    ).toBeNull();

    // Shakedown run does not false-match a full run
    expect(
      findRecentMatchingRun({
        ...baseInput,
        recentRuns: [makeRecord({ variant: 'shakedown-calibrated' })],
      })
    ).toBeNull();
  });

  it('formats age labels cleanly across minutes, hours, and days', () => {
    expect(formatDuplicateAgeLabel(0.4)).toBe('< 1 hour ago');
    expect(formatDuplicateAgeLabel(1.1)).toBe('1 hour ago');
    expect(formatDuplicateAgeLabel(14.6)).toBe('15 hours ago');
    expect(formatDuplicateAgeLabel(72)).toBe('3 days ago');
  });

  it('detects 1-task-suite multi-arm comparisons and stays silent for 1-arm or >=2-task suites', () => {
    const warnSingle = detectOneTaskSuiteWarning({
      suites: [{ suitePath: 'suites/smoke.yaml', taskCount: 1 }],
      totalArmCount: 2,
    });
    expect(warnSingle).not.toBeNull();
    expect(warnSingle?.affectedSuites).toEqual(['suites/smoke.yaml']);
    expect(warnSingle?.message).toContain(ONE_TASK_SUITE_WARNING_TEXT);

    const warnGroup = detectOneTaskSuiteWarning({
      suites: [
        { suitePath: 'suites/calibrated.yaml', taskCount: 10 },
        { suitePath: 'envs/prod/suites/tiny.yaml', taskCount: 1 },
      ],
      totalArmCount: 3,
    });
    expect(warnGroup?.affectedSuites).toEqual(['envs/prod/suites/tiny.yaml']);

    // Single arm or multi-task or unknown task count -> null
    expect(
      detectOneTaskSuiteWarning({ suites: [{ suitePath: 'suites/smoke.yaml', taskCount: 1 }], totalArmCount: 1 })
    ).toBeNull();
    expect(
      detectOneTaskSuiteWarning({ suites: [{ suitePath: 'suites/calibrated.yaml', taskCount: 10 }], totalArmCount: 2 })
    ).toBeNull();
    expect(
      detectOneTaskSuiteWarning({
        suites: [{ suitePath: 'envs/prod/suites/unknown.yaml', taskCount: null }],
        totalArmCount: 2,
      })
    ).toBeNull();
  });

  it('builds RecentMeasurementRecord list from already-loaded gate rows + configByRunId with 0 SQL', () => {
    const cfg: ConfigVersionRow = {
      run_id: 'job-500-cand',
      measurement_id: 'job-500',
      is_reference: false,
      config_fingerprint: 'a'.repeat(64),
      first_seen_at: '2026-12-12T06:00:00Z',
      first_seen_date: '2026-12-12',
      measurement_count: 1,
      suite_digest: null,
      run_started_at: '2026-12-12T05:30:00Z',
      baseline_config_fingerprint: null,
      diff_fields: [],
      config_version_name: 'v1',
      harness: 'claude-code',
      harness_version: '1.0',
      model: 'test_cat.cap_gateway.coding_opus',
      configured_primary_model: 'test_cat.cap_gateway.coding_opus',
      reasoning_effort: 'medium',
      skills: ['skills/demo/v1'],
      mcp_servers: ['test_cat.mcp_tools.docs'],
      policy_digest: 'p',
      variant: 'arm:cand',
      kit_commit: 'c',
    };
    const records = buildRecentMeasurementRecords(
      [
        {
          run_id: 'job-500-cand',
          card_comparison: 'job-500',
          suite: 'suites/calibrated.yaml',
          harness: 'claude-code',
          model: 'test_cat.cap_gateway.coding_opus',
          verdict: 'better',
          pass_at_1: 0.9,
          valid_trials: 40,
          gated_at: '2026-12-12T06:00:00Z',
        },
      ],
      new Map([[cfg.run_id, cfg]])
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      runId: 'job-500-cand',
      measurementId: 'job-500',
      skills: ['skills/demo/v1'],
      mcpServers: ['test_cat.mcp_tools.docs'],
      verdict: 'better',
      passAt1: 0.9,
      validTrials: 40,
    });
  });
});
