In `ops/bootstrap.py`, the notebook mints `cap-trial`'s OAuth secret into `<catalog>.cap_secrets.cap_trial_oauth`, but never records its `secret_id` and `expire_time` into `<catalog>.cap_obs.secret_expiry` where the command center checks for upcoming secret expirations.

Update `ops/bootstrap.py`:
- Have `trial_secret()` return a dict `{"secret_id": ..., "expire_time": ...}` (ISO-8601 UTC `YYYY-MM-DDTHH:MM:SSZ`) when the UC secret exists and its comment names a live SP secret, `{"secret_id": None, "expire_time": None}` when the UC secret exists without a matching live SP secret, or `None` when it does not exist yet. Store this in `result["trial_secret"]` and store the validated warehouse ID in `result["warehouse"]`.
- Add `run_sql(client, warehouse, statement, params, sleep=time.sleep)` using `client.statement_execution.execute_statement(..., wait_timeout="50s", parameters=...)` with named `STRING` parameters, polling `get_statement` up to 30 times (sleeping 10s between polls) while `PENDING` or `RUNNING`. If still `PENDING`/`RUNNING` after polling, call `cancel_execution` and raise `Stop`. If state is not `SUCCEEDED`, raise `Stop` naming the state and first line of the error message. Return `reply.result.data_array or []`.
- Add `secret_expiry(client, catalog, warehouse, trial, secret, rows, sleep=time.sleep)`:
  - Do nothing if `secret` is `None` or lacks `secret_id`.
  - Check `client.tables.exists(f"{catalog}.cap_obs.secret_expiry").table_exists`. If it does not exist yet, emit an `INFO` row `"secret expiry"` explaining that `install` will record it once Terraform creates the table.
  - Otherwise query `SELECT count(*) FROM IDENTIFIER(:tbl) WHERE secret_id = :secret_id` with backtick-quoted catalog in `:tbl`. If count > 0, emit an `ALREADY` row `"secret expiry"`.
  - Otherwise `INSERT INTO IDENTIFIER(:tbl) (checked_at, principal_name, application_id, secret_id, expire_time) VALUES (current_timestamp(), 'cap-trial', :application_id, :secret_id, CAST(:expire_time AS TIMESTAMP))` and emit a `DONE` row `"secret expiry"`.
  - Never stop the run on any error: catch `Stop` (use its message), `DatabricksError` (class name + first line up to 300 chars), and any other `Exception` (class name only), and emit a `FIX` row `"secret expiry"`.
- Call `secret_expiry` only in `prepare` (when `write` is True in `intake()`) and at the end of `install_job()` (never in `check`, `reopen`, or `remove`).

The repository is in /app.
