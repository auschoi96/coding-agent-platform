When a Terraform `apply` fails to create a Unity Catalog table or view in `ops/cap_kit_ops/deploy.py`, the Databricks Terraform provider only prints `"statement failed to execute: FAILED"` and drops the SQL warehouse's actual error.

Update `ops/cap_kit_ops/deploy.py` so that after each Terraform `apply` (initial or retry) that actually ran and failed, it queries SQL query history once for the current deployer's failed statements in that apply's time window and logs a sanitized summary event without logging raw SQL or masking the Terraform failure.

## Interface
- **Clock helper (`ops/cap_kit_ops/deploy.py`):**
  - Define a module-level `now_ms() -> int` helper. Call `now_ms()` once right before each `terraform apply` starts (to capture `start_time_ms`) and once when querying history after a failed apply (to capture `end_time_ms`), so each retry uses its own apply's start time.
- **Query history request:**
  - Call `GET /api/2.0/sql/history/queries` once (no retries, no wait) with query parameters:
    - `"filter_by.user_ids"`: the current deployer's user ID (`client.current_user.me().id`) as a **bare string** (not a list),
    - `"filter_by.statuses"`: `"FAILED"`,
    - `"filter_by.query_start_time_range.start_time_ms"` and `"filter_by.query_start_time_range.end_time_ms"`,
    and **omit** `"filter_by.warehouse_ids"`. Do not call it when apply succeeds, when Terraform never ran (e.g. Lakebase credential failure), or when the user ID is missing/empty.
- **Structured JSON event (`"step": "terraform_failed_statements"`):**
  - On success (`"ok": True`): `"count"`, `"statements"` where each entry is `{"type": <statement_type>, "object": <created table/view name or None>, "error": <bracketed error class without brackets>}` if `error_message` starts with `[CLASS]`, otherwise `{"type": ..., "object": ..., "message": <first line of error_message or None>}`. Never log `query_text` or subsequent lines of `error_message`.
  - Include `"more": True` only when `has_next_page` is truthy (omit `"more"` otherwise). Include `"note"` starting with `"none: the failure may not be a SQL statement's"` only when `count == 0` (omit `"note"` when `count > 0`).
  - On error (`"ok": False`): set `"reason"` to `"this run's user ID can't be read, so query history isn't read"` when `client.current_user.me().id` is missing/empty (without querying history), or `f"query history can't be read: {type(exc).__name__}"` on an SDK error or malformed response (class name only, never response body; a non-mapping response or non-mapping entry in `res` must surface as `"query history can't be read: AttributeError"`).

The repository is in /app.
