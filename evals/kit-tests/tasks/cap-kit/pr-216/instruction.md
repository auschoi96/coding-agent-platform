When `ops/bootstrap.py` is run interactively on Databricks serverless compute, creating widgets only inside `main()` (which ends with `dbutils.notebook.exit`) and importing `dbutils` from `databricks.sdk.runtime` can leave the notebook's widget bar empty.

Refactor `ops/bootstrap.py` so that:
- Extract all ten widget declarations (`mode`, `catalog`, `release`, `env`, `account`, `adopt`, `warehouse`, `developers`, `trace_table`, `confirm`) in their existing order into a helper function `make_widgets(dbutils, client) -> None`, and call it from `main(dbutils, client, ...)`.
- Add a dedicated notebook cell (`# COMMAND ----------`) before the final execution cell that, when `"dbutils" in globals()`, calls `make_widgets(globals()["dbutils"], WorkspaceClient())`.
- Update the final execution cell so it runs when `"dbutils" in globals()` (rather than `if __name__ == "__main__":` + `from databricks.sdk.runtime import dbutils`), using `globals()["dbutils"]` for `main(...)`, `own_source(...)`, and `notebook.exit(json.dumps(outcome))`.
- Keep the module importable cleanly in tests (where `"dbutils"` is not in `globals()`), and add step 0 to the top markdown instructions telling the admin to click Run all once so the widgets appear.

The repository is in /app.
