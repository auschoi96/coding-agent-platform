When a Terraform `apply` fails to create a Unity Catalog table or view in `ops/cap_kit_ops/deploy.py`, the Databricks Terraform provider only prints `"statement failed to execute: FAILED"` and drops the SQL warehouse's actual error.

Update `ops/cap_kit_ops/deploy.py` so that after each Terraform apply that actually ran and failed (both the initial `apply` and `retry_apply`, but not when Lakebase credential minting failed before Terraform ran):
- Query `/api/2.0/sql/history/queries` once (`max_results: 50`) filtered by the current deployer's user ID (`client.current_user.me().id`), `filter_by.statuses: "FAILED"`, and `filter_by.query_start_time_range.start_time_ms` / `end_time_ms` starting from when that apply began.
- If the current user ID cannot be read or is empty, emit a `terraform_failed_statements` event with `ok=False` and do not query history without a user filter.
- Emit a `terraform_failed_statements` event (`ok=True`, `count`, `statements`) listing each failed statement's `type` (`statement_type`), the created `object` extracted from `CREATE [OR REPLACE] TABLE|VIEW [IF NOT EXISTS] <name>` (or `None`), and either `error` (the bracketed error class prefix like `UC_HIVE_METASTORE_DISABLED_EXCEPTION` when present) or `message` (the first line of `error_message`, truncated to 200 chars, or `None`). Never log the raw SQL `query_text`.
- Include `more=True` when `has_next_page` is truthy, and include a neutral `note` when zero failed statements are returned.
- Never let a query-history lookup failure or unexpected response shape stop or mask the Terraform stage: catch exceptions and emit `terraform_failed_statements` with `ok=False` naming only the exception class name.

The repository is in /app.
