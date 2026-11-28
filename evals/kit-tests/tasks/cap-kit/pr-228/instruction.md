When a Terraform `apply` fails to create a Unity Catalog table or view in `ops/cap_kit_ops/deploy.py`, the Databricks Terraform provider only prints `"statement failed to execute: FAILED"` and drops the SQL warehouse's actual error.

Update `ops/cap_kit_ops/deploy.py` so that after each Terraform apply that actually ran and failed (both the initial `apply` and `retry_apply`, but not when Lakebase credential minting failed before Terraform ran):
- Query `/api/2.0/sql/history/queries` once (`max_results: 50`) filtered by the current deployer's user ID (`client.current_user.me().id`), `filter_by.statuses: "FAILED"`, and `filter_by.query_start_time_range.start_time_ms` / `end_time_ms` starting from when that apply began.
- If the current user ID cannot be read or is empty, emit a `terraform_failed_statements` event with `ok=False` and do not query history without a user filter.
- Emit a `terraform_failed_statements` event (`ok=True`, `count`, `statements`) listing each failed statement's `type` (`statement_type`), the created `object` extracted from `CREATE [OR REPLACE] TABLE|VIEW [IF NOT EXISTS] <name>` (or `None`), and either `error` (the bracketed error class prefix like `UC_HIVE_METASTORE_DISABLED_EXCEPTION` when present) or `message` (the first line of `error_message`, truncated to 200 chars, or `None`). Never log the raw SQL `query_text`.
- Include `more=True` when `has_next_page` is truthy, and include a neutral `note` when zero failed statements are returned.
- Never let a query-history lookup failure or unexpected response shape stop or mask the Terraform stage: catch exceptions and emit `terraform_failed_statements` with `ok=False` naming only the exception class name.

## Interface
- **Clock helper (`ops/cap_kit_ops/deploy.py`):**
  - Define a module-level `now_ms() -> int` helper. Call `now_ms()` once right before each `terraform apply` starts (to capture `start_time_ms`) and once when querying history after a failed apply (to capture `end_time_ms`), so each retry uses its own apply's start time.
- **Query history request:**
  - Call `GET /api/2.0/sql/history/queries` once (no retries, no wait) with query parameters `filter_by.user_ids`, `filter_by.statuses: "FAILED"`, `filter_by.query_start_time_range.start_time_ms`, `filter_by.query_start_time_range.end_time_ms`, and `max_results: 50`, and **omit** `filter_by.warehouse_ids`. Do not call it when apply succeeds or when Terraform never ran.
- **Structured JSON event (`"step": "terraform_failed_statements"`):**
  - On success (`"ok": True`): `"count"`, `"statements"` where each entry is `{"type": <statement_type>, "object": <created table/view name or None>, "error": <bracketed error class without brackets>}` if `error_message` starts with `[CLASS]`, otherwise `{"type": ..., "object": ..., "message": <first line of error_message truncated to 200 chars or None>}`. Never log `query_text` or subsequent lines of `error_message`.
  - Include `"more": True` only when `has_next_page` is truthy (omit `"more"` otherwise). Include `"note"` starting with `"none: the failure may not be a SQL statement's"` only when `count == 0` (omit `"note"` when `count > 0`).
  - On error (`"ok": False`): set `"reason"` to `"this run's user ID can't be read, so query history isn't read"` when `client.current_user.me().id` is missing/empty (without querying history), or `f"query history can't be read: {type(exc).__name__}"` on an SDK error or malformed response (class name only, never response body; a non-mapping response or non-mapping entry in `res` must surface as `"query history can't be read: AttributeError"`).

The repository is in /app.
