import { parsePlainKitYaml } from './input-edits';
import type { SqlRunner } from './install-record';
import type { BenchmarkSuiteSummary } from '../shared/benchmark-types';

// Keep both populations intact. Only aggregate counts leave the caller's SQL context.
export async function sampleCoverage(
  profileText: string,
  catalog: string,
  runSql: SqlRunner
): Promise<BenchmarkSuiteSummary['sampleCoverage']> {
  try {
    const { sample_manifest: manifest, suite_role: role } = parsePlainKitYaml(profileText);
    if (role !== 'value' || !manifest || typeof manifest !== 'object' || !('adopted_session_ids' in manifest))
      return null;
    const ids: unknown = manifest.adopted_session_ids;
    if (
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && id.trim() && id === id.trim()) ||
      new Set(ids).size !== ids.length
    )
      return null;
    const rows = await runSql(
      `WITH reviews AS (
         SELECT get_json_object(inputs,'$.session_id') AS sid,
                get_json_object(expectations,'$.session_outcome.value') AS outcome,
                from_json(get_json_object(inputs,'$.reasons'),'ARRAY<STRING>') AS reasons
         FROM IDENTIFIER(:reviews)
         QUALIFY row_number() OVER (PARTITION BY get_json_object(inputs,'$.session_id') ORDER BY last_update_time DESC) = 1
       ), sampled AS (
         SELECT DISTINCT r.sid FROM reviews r
         JOIN IDENTIFIER(:costs) c ON c.client_session_id = r.sid
         WHERE array_contains(r.reasons,'sampled') AND r.outcome IN ('done','partly_done','not_done')
       )
       SELECT count(*), count_if(array_contains(from_json(:adopted,'ARRAY<STRING>'),sid)) FROM sampled`,
      {
        reviews: `${catalog}.cap_evals.session_review`,
        costs: `${catalog}.cap_obs.agent_session_costs`,
        adopted: JSON.stringify(ids),
      }
    );
    if (rows.length !== 1 || rows[0].length !== 2 || !rows[0].every((n) => /^\d+$/.test(n))) return null;
    const [sampled, matched] = rows[0].map(Number);
    if (!Number.isSafeInteger(sampled) || !Number.isSafeInteger(matched) || matched > Math.min(ids.length, sampled))
      return null;
    return { sampled, matched, unmatched: sampled - matched, adopted: ids.length };
  } catch {
    return null;
  }
}
