import { describe, expect, it, vi } from 'vitest';
import { selectedExampleContext } from '@app/server/assistant/studio-examples';
import { scrubIntakeMetadata } from '@app/server/benchmark-logic';
import type { SqlRunner } from '@app/server/install-record';

const row = ['saved', 'agent_turns', 'codex', 'good', 'Compare totals', 'report', '12'];

describe('Study Studio selected example evidence', () => {
  it('refuses legacy metadata that the saved example list would redact, before returning a prompt', async () => {
    const privateField = 'synthetic-private-field';
    const goal = JSON.stringify({ task: 'Review', api_key: privateField });
    expect(scrubIntakeMetadata(goal)).not.toContain(privateField);
    for (const [index, value] of [
      [4, goal],
      [4, JSON.stringify(goal)],
      [4, 'Review this export:\n' + JSON.stringify([{ settings: { apiKey: privateField } }], null, 2)],
      [5, `{"nested":{"client\\u005fsecret":"${privateField}"}}`],
      [2, `{"ａｐｉ＿ｋｅｙ":"${privateField}"}`],
      [3, JSON.stringify({ payload: JSON.stringify({ password: privateField }) })],
    ] as const) {
      const legacy = [...row];
      legacy[index] = value;
      const runSql = vi.fn<SqlRunner>().mockResolvedValue([['other', ...row.slice(1)], legacy]);
      await expect(selectedExampleContext('kit', runSql, ['other', 'saved'], [])).rejects.toThrow(
        /^Review the example metadata\.$/
      );
    }
  });

  it('preserves formatted JSON and admits only the selected unexpired summaries', async () => {
    const goal = '  {\n "task": "Review", "id": 9007199254740993, "max_tokens": 42, "api_key": "<redacted>"\n} ';
    const runSql = vi.fn<SqlRunner>().mockResolvedValue([[...row.slice(0, 4), goal, ...row.slice(5)]]);
    const prompt = await selectedExampleContext('kit', runSql, ['saved'], []);
    const [statement, params] = runSql.mock.calls[0];
    expect(statement).toContain(
      'active = true AND (retention_expires_at IS NULL OR retention_expires_at > current_timestamp())'
    );
    expect(statement).not.toMatch(/notes|volume_path|created_by|source_session_id|transcript/);
    expect(params).toEqual({ tbl: 'kit.cap_evals.benchmark_examples', ids: '["saved"]' });
    const body = prompt.split('<untrusted_data source="selected_examples">\n')[1].split('\n')[0];
    expect(JSON.parse(body)).toMatchObject([{ example_id: 'saved', suite_goal: goal }]);
    await expect(selectedExampleContext('kit', runSql, ['expired', 'saved'], [])).rejects.toThrow(
      /^Check the selected examples\.$/
    );
  });

  it('keeps the original metadata and normalized size limits and checks the denylist', async () => {
    for (const goal of ['x'.repeat(48 * 1024), 'Ⅷ'.repeat(13 * 1024), 'ｒestricted-example']) {
      const runSql = vi.fn<SqlRunner>().mockResolvedValue([[...row.slice(0, 4), goal, ...row.slice(5)]]);
      await expect(selectedExampleContext('kit', runSql, ['saved'], ['restricted-example'])).rejects.toThrow(
        /^Review the example metadata\.$/
      );
    }
  });
});
