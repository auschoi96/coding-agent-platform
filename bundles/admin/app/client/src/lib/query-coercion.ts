import type { QueryRegistry } from '@databricks/appkit-ui/react';

export type CoercibleQueryKey = keyof {
  [K in keyof QueryRegistry as string extends K ? never : K]: QueryRegistry[K];
};

const ADOPTION_NUMERIC_COLUMNS = [
  'active_devs_7d',
  'active_dev_days_7d',
  'priced_dev_days_7d',
  'unpriced_cost_rows_7d',
  'requests_7d',
  'tokens_7d',
  'list_cost_7d',
  'cost_per_active_dev_day',
  'sessions_30d',
  'null_session_requests_7d',
];

/**
 * Numeric SQL columns per analytics query, matching `shared/appkit-types/analytics.d.ts`.
 * Pinned 100% column-for-column against `analytics.d.ts` by `query-coercion.test.ts`.
 *
 * Databricks SQL Statement Execution API (`format: "JSON_ARRAY"` in `@databricks/appkit`)
 * returns every non-null cell as a string (`"15889"`, `"4.50"`, …). Coercing once at the
 * query boundary turns numeric SQL cells into finite JS numbers (and non-numeric strings
 * into `null`, never `NaN` or `0`) before any page code runs.
 */
export const QUERY_NUMERIC_COLUMNS: Record<CoercibleQueryKey, readonly string[]> = {
  canary_latest: ['mde', 'pass_at_1', 'baseline_pass_at_1', 'delta', 'valid_trials', 'excluded_trials'],
  change_markers_daily: ['change_count'],
  changes: [],
  ci_runs: ['plan_add', 'plan_change', 'plan_delete', 'run_attempt'],
  drift_check_history: ['plan_add', 'plan_change', 'plan_delete', 'run_attempt'],
  drift_check_latest: ['plan_add', 'plan_change', 'plan_delete'],
  eval_arm_latency: [
    'p50_sec',
    'p95_sec',
    'agent_p50_sec',
    'agent_p95_sec',
    'setup_p50_sec',
    'verifier_p50_sec',
    'avg_total_tokens',
    'avg_output_tokens',
    'avg_agent_steps',
    'avg_tool_calls',
    'total_tokens_sum',
    'command_calls_sum',
    'command_failures_sum',
    'tool_calls_sum',
    'tool_hallucinations_sum',
    'pass_count',
    'trial_count',
  ],
  eval_compare_tasks: ['pass_count', 'trial_count', 'agent_p50_sec'],
  eval_config_versions: ['measurement_count'],
  eval_gate_metric_cis: [
    'range_min',
    'range_max',
    'arm_mean',
    'baseline_mean',
    'delta',
    'ci_low',
    'ci_high',
    'se',
    'mde',
    'n_tasks',
    'cand_tasks',
    'cand_trials',
    'baseline_trials',
    'k_min',
  ],
  eval_measurements_list: [
    'needs_you_count',
    'total_measurements',
    'meas_row_num',
    'mde',
    'pass_at_1',
    'baseline_pass_at_1',
    'delta',
    'ci_low',
    'ci_high',
    'tasks',
    'valid_trials',
    'excluded_trials',
    'est_list_cost_per_success',
  ],
  eval_passing_pending_integrity: ['passing_pending_count'],
  eval_pilot_task_rates: ['pass_count', 'trial_count'],
  eval_run_metrics: ['avg_score', 'trial_count'],
  eval_run_task_rates: ['pass_count', 'trial_count'],
  eval_runs: ['results'],
  fleet_active_1h: ['agents', 'requests', 'null_session_requests'],
  fleet_sessions_fast: ['sessions', 'model_errors'],
  gate_results: [
    'mde',
    'pass_at_1',
    'baseline_pass_at_1',
    'delta',
    'ci_low',
    'ci_high',
    'tasks',
    'valid_trials',
    'excluded_trials',
    'est_list_cost_per_success',
  ],
  gateway_24h: ['requests', 'succeeded', 'denied', 'throttled', 'server_errors', 'failed'],
  harness_session_reporting_7d: ['requests_7d', 'null_session_requests_7d'],
  harness_versions: ['principals', 'requests'],
  home_adoption_7d: ADOPTION_NUMERIC_COLUMNS,
  integrity_run_flags: [],
  integrity_summary: ['trials_scanned', 'hack', 'suspicious', 'no_trajectory'],
  latest_deploys: ['plan_add', 'plan_change', 'plan_delete'],
  partial_group_launches: [],
  probe_freshness: ['probe_requests'],
  quality_summary: ['trials', 'lint_new', 'security_new_high', 'secrets_new', 'trials_with_extra_files'],
  review_dataset: ['present'],
  review_pending: ['items', 'pending'],
  secret_expiry: ['days_left'],
  service_usage_7d: [
    'requests',
    'succeeded',
    'throttled',
    'denied',
    'server_errors',
    'worst_daily_p95_ms',
    'output_tokens',
    'requesters',
    'list_cost',
  ],
  service_usage_daily_7d: ['requests', 'throttled', 'denied', 'server_errors', 'list_cost', 'unpriced_rows'],
  session_failure_clusters: ['session_count'],
  sessions_7d: ['sessions', 'looped', 'touched_credentials', 'tool_errors', 'model_errors'],
  task_proof_status: ['oracle_passed', 'nop_failed'],
  task_quarantine: [],
  value_adoption_7d: ADOPTION_NUMERIC_COLUMNS,
  value_change_effects: [
    'plan_add',
    'plan_change',
    'plan_delete',
    'pass_at_1',
    'baseline_pass_at_1',
    'delta',
    'ci_low',
    'ci_high',
    'mde',
    'est_list_cost_per_success',
    'valid_trials',
    'tasks',
    'pre_sessions',
    'pre_active_devs',
    'post_sessions',
    'post_active_devs',
  ],
  value_change_effects_unlinked: [
    'plan_add',
    'plan_change',
    'plan_delete',
    'pass_at_1',
    'baseline_pass_at_1',
    'delta',
    'ci_low',
    'ci_high',
    'mde',
    'est_list_cost_per_success',
    'valid_trials',
    'tasks',
    'pre_sessions',
    'pre_active_devs',
    'post_sessions',
    'post_active_devs',
  ],
  value_non_value_counts: ['unlabelled_runs', 'guard_or_diagnostic_runs', 'other_role_runs'],
  value_sample_draws_latest: ['requested_n', 'eligible_n', 'sampled_n', 'draw_count'],
  value_sample_review_status: ['total_drawn', 'labelled', 'unlabelled', 'offline_testable_yes'],
  value_session_outcomes: ['sampled_cost', 'sampled_done', 'sampled_judged'],
  value_suite_builder_presence: [],
  value_table_presence: [],
  value_work_type_chips: ['example_count'],
  value_work_types: [
    'pass_at_1',
    'baseline_pass_at_1',
    'delta',
    'ci_low',
    'ci_high',
    'mde',
    'est_list_cost_per_success',
    'valid_trials',
    'tasks',
    'p50_sec',
    'p95_sec',
    'trial_count',
  ],
};

/**
 * Array SQL columns per analytics query, matching `shared/appkit-types/analytics.d.ts`.
 * Pinned 100% column-for-column against `analytics.d.ts` by `query-coercion.test.ts`.
 *
 * With `format: "JSON_ARRAY"`, `@databricks/appkit` only JSON.parses `type_name === "STRING"`
 * cells, so `ARRAY<STRING>` columns arrive as JSON text (`'["reason 1","reason 2"]'`).
 * Coercing once at the query boundary parses them into JS arrays (and malformed JSON into
 * `null`, never crashing) before any page or helper reads them.
 */
export const QUERY_ARRAY_COLUMNS: Record<CoercibleQueryKey, readonly string[]> = {
  canary_latest: ['reasons'],
  change_markers_daily: [],
  changes: [],
  ci_runs: [],
  drift_check_history: [],
  drift_check_latest: [],
  eval_arm_latency: [],
  eval_compare_tasks: [],
  eval_config_versions: ['skills', 'mcp_servers', 'diff_fields'],
  eval_gate_metric_cis: [],
  eval_measurements_list: ['reasons', 'stable_tasks_broken', 'skills'],
  eval_passing_pending_integrity: [],
  eval_pilot_task_rates: [],
  eval_run_metrics: [],
  eval_run_task_rates: [],
  eval_runs: [],
  fleet_active_1h: [],
  fleet_sessions_fast: [],
  gate_results: ['reasons', 'stable_tasks_broken'],
  gateway_24h: [],
  harness_session_reporting_7d: [],
  harness_versions: [],
  home_adoption_7d: [],
  integrity_run_flags: [],
  integrity_summary: [],
  latest_deploys: [],
  partial_group_launches: [],
  probe_freshness: [],
  quality_summary: [],
  review_dataset: [],
  review_pending: [],
  secret_expiry: [],
  service_usage_7d: [],
  service_usage_daily_7d: [],
  session_failure_clusters: [],
  sessions_7d: [],
  task_proof_status: [],
  task_quarantine: [],
  value_adoption_7d: [],
  value_change_effects: [],
  value_change_effects_unlinked: [],
  value_non_value_counts: [],
  value_sample_draws_latest: [],
  value_sample_review_status: [],
  value_session_outcomes: [],
  value_suite_builder_presence: [],
  value_table_presence: [],
  value_work_type_chips: ['work_types'],
  value_work_types: ['reasons'],
};

/**
 * Boolean SQL columns per analytics query, matching `shared/appkit-types/analytics.d.ts`.
 * Pinned 100% column-for-column against `analytics.d.ts` by `query-coercion.test.ts`.
 *
 * Databricks SQL Statement Execution API (`format: "JSON_ARRAY"` in `@databricks/appkit`)
 * returns BOOLEAN cells as strings (`"true"` / `"false"`). In JS, `Boolean("false")` and
 * `if ("false")` are truthy — coercing once at the query boundary turns `"true"`/`"false"`
 * into real JS booleans (and any other value into `null`) before any page or shared helper runs.
 */
export const QUERY_BOOLEAN_COLUMNS: Record<CoercibleQueryKey, readonly string[]> = {
  canary_latest: [],
  change_markers_daily: [],
  changes: [],
  ci_runs: [],
  drift_check_history: [],
  drift_check_latest: [],
  eval_arm_latency: [],
  eval_compare_tasks: ['is_reference', 'is_sandbox_void', 'is_withheld', 'is_quarantined'],
  eval_config_versions: ['is_reference'],
  eval_gate_metric_cis: ['post_gate_hack', 'baseline_post_gate_hack'],
  eval_measurements_list: ['needs_you', 'measurement_sandbox_void', 'is_reference'],
  eval_passing_pending_integrity: [],
  eval_pilot_task_rates: [],
  eval_run_metrics: [],
  eval_run_task_rates: [],
  eval_runs: [],
  fleet_active_1h: [],
  fleet_sessions_fast: [],
  gate_results: [],
  gateway_24h: [],
  harness_session_reporting_7d: [],
  harness_versions: [],
  home_adoption_7d: [],
  integrity_run_flags: ['answered'],
  integrity_summary: [],
  latest_deploys: [],
  partial_group_launches: [],
  probe_freshness: [],
  quality_summary: [],
  review_dataset: [],
  review_pending: [],
  secret_expiry: ['newest'],
  service_usage_7d: [],
  service_usage_daily_7d: [],
  session_failure_clusters: [],
  sessions_7d: [],
  task_proof_status: [],
  task_quarantine: [],
  value_adoption_7d: [],
  value_change_effects: [],
  value_change_effects_unlinked: [],
  value_non_value_counts: [],
  value_sample_draws_latest: [],
  value_sample_review_status: [],
  value_session_outcomes: [],
  value_suite_builder_presence: [],
  value_table_presence: [],
  value_work_type_chips: [],
  value_work_types: [],
};

/**
 * Coerce a single SQL JSON_ARRAY cell in a numeric column to a finite JS number, or `null`.
 * Non-numeric strings (`""`, `"N/A"`, `"NaN"`, `"Infinity"`) become `null` — never `NaN` or `0` —
 * so unknown / missing values stay honest across the UI.
 */
export function coerceSqlNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * Coerce a single SQL JSON_ARRAY cell in an ARRAY column to a JS array, or `null`.
 * Already-parsed arrays pass through unchanged; JSON-encoded array strings are parsed;
 * malformed JSON or non-array values become `null` (never crashing).
 */
export function coerceSqlArray(value: unknown): unknown[] | null {
  if (value === null || value === undefined) return null;
  if (isUnknownArray(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isUnknownArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Coerce a single SQL JSON_ARRAY cell in a BOOLEAN column to a JS boolean, or `null`.
 * Accepts real booleans and `"true"` / `"false"` strings (trimmed, case-insensitive);
 * anything else (`""`, `"1"`, `"0"`, `"yes"`, non-boolean values, `null`/`undefined`)
 * becomes `null` — never silently truthy.
 */
export function coerceSqlBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
    return null;
  }
  return null;
}

/**
 * Coerce every declared numeric, array, and boolean column on each row of an analytics query result.
 * Returns a new array only when rows are present and the query declares coercible columns;
 * leaves all other columns and `null`/`undefined` untouched.
 */
export function coerceAnalyticsRows<K extends CoercibleQueryKey>(
  queryKey: K,
  rows: QueryRegistry[K]['result'] | null | undefined
): QueryRegistry[K]['result'] | null {
  if (rows === null || rows === undefined) return null;
  if (!Array.isArray(rows)) return rows;
  const numCols = QUERY_NUMERIC_COLUMNS[queryKey];
  const arrCols = QUERY_ARRAY_COLUMNS[queryKey];
  const boolCols = QUERY_BOOLEAN_COLUMNS[queryKey];
  if (
    (!numCols || numCols.length === 0) &&
    (!arrCols || arrCols.length === 0) &&
    (!boolCols || boolCols.length === 0)
  ) {
    return rows;
  }
  const out = rows.map((row) => {
    if (typeof row !== 'object' || row === null) return row;
    const record: Record<string, unknown> = { ...row };
    let changed = false;
    if (numCols) {
      for (const col of numCols) {
        if (col in record) {
          const coerced = coerceSqlNumber(record[col]);
          if (coerced !== record[col]) {
            record[col] = coerced;
            changed = true;
          }
        }
      }
    }
    if (arrCols) {
      for (const col of arrCols) {
        if (col in record) {
          const coerced = coerceSqlArray(record[col]);
          if (coerced !== record[col]) {
            record[col] = coerced;
            changed = true;
          }
        }
      }
    }
    if (boolCols) {
      for (const col of boolCols) {
        if (col in record) {
          const coerced = coerceSqlBoolean(record[col]);
          if (coerced !== record[col]) {
            record[col] = coerced;
            changed = true;
          }
        }
      }
    }
    return changed ? record : row;
  });
  return out as QueryRegistry[K]['result'];
}
