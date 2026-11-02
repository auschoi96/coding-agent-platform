# Evidence: a row filter can hide the trace rows from their writers without breaking ingest (2026-11-02)

The MLflow tracing plugin's writer needs `SELECT` and `MODIFY` on the four `cap_agents_*` tables; on `MODIFY` alone the export fails with
"Failed to get signed principal context token" (`m5-client-tracing.md`). So a writer can read every row, prompts and responses in full.
This file records a trial of a row filter that hides the rows from the writers while their ingest keeps working.

## Why not a per-user filter
- The spans table has no user column. Its `service_name` is `unknown_service:node` on every row; the `resource` struct holds host, process (the OS user, `root`) and SDK fields only.
- The trace metadata view has `mlflow.trace.user`, but it was empty in both test traces, and it is set by the client, so a writer could write anyone's name.
- The unified gateway table's row filters apply only on `service_name` (`m5-observability-review.md`). That table needs the account preview and was not available.
- So the filter hides rows by **principal**: writers write, and read nothing.

## What was tried
Three scripts run by the project owner (auto mode blocks changes to the shared metastore for the agent). Kit-owned schema `cap_traces` only; no governed tag, nothing in `system.ai`.
1. `on` (06:00:49Z). Baseline as the developer: 2 rows in `cap_agents_otel_spans`, table version 1. Created a SQL function `cap_trial_deny_all()`
   (`RETURNS BOOLEAN RETURN FALSE`, no arguments) and an ABAC row filter policy on the schema:
   - `policy_type POLICY_TYPE_ROW_FILTER`, `on_securable_type SCHEMA` (`cap_traces`), `for_securable_type TABLE`;
   - `to_principals` the application ID of `cap-probe` and the developer (so the filter could be watched from here);
   - `row_filter.function_name` the function; no `match_columns`, no tag.
2. The existing landing test (06:06:08 to 06:06:19Z): one Claude Code session in a client container as `cap-probe`, with the tracing tier on.
3. `off` (06:07:34Z): checks, removes the policy and the function.

## Result
| Check | Observed |
|---|---|
| Policy API | Accepted a schema-level row filter policy with no tag and no column match |
| Filter effective | The developer, who owns the tables, saw 0 rows at the first poll, 2 s after the policy was created (06:01:00 to 06:01:02) |
| Ingest while the filter was on | The Stop hook "finished with status 0 (3669ms)"; the spans table went from version 1 to 2 |
| Rows after the filter was removed | 4 rows (2 before). Both new spans (`claude_code_conversation`, `llm`) carry the session marker `captrace-1793599568`, checked afterwards with a cast of `attributes` to string |
| After removal | The first poll after the delete (06:08:01Z) already showed 4 rows; the delete's own time was not logged |
| Cleanup | No policy on `cap_traces`, function dropped, `cap-probe` back to `["workspace-consume"]` |

- **The ingest principal was in the filter's list and still wrote.** `cap-probe` was a named principal in the policy while its session exported.
- **Owners are not exempt.** The developer owns the tables and is a workspace admin, and was filtered. A kit policy must exempt readers explicitly.
- **My own marker check printed nothing** (a variant path that did not match), so I re-ran it with a cast and the marker is present in both new spans.

## What this does not show
- **`cap-probe`'s own reads were not observed.** It has no SQL access here, so the "writer reads nothing" claim for it rests on the developer being filtered by the same policy.
- **`except_principals` was not tried,** so the kit's exemption for readers is untested. Neither were group principals, many writers, or a long session.
- **The MLflow UI or API as a filtered user,** and the `cap_agents_trace_*` views (they were not granted to writers), were not checked.
- **Only the spans table was counted.** The logs, metrics and annotations tables got the same policy; whether ingest wrote to them was not checked.
- **A writer can still change or delete rows.** `MODIFY` is not narrowed, so integrity is open; the filter only protects confidentiality.
- **Writers lose their own traces.** Nobody who writes can read; that is the price of no trusted user column.
- **The Terraform resource** (`databricks_policy_info.trace_row_filter`, variable `trace_row_filter_function`) was planned as `cap-ci`, not applied. The trial used the API.
- **The policy covers every table in `cap_traces`** for the listed principals, including the eval and harbor tables. During the trial that included the developer for minutes.
- **A retention policy** is still not built.
