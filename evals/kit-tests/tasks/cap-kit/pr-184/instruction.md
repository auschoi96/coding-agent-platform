In `ops/bootstrap.py`, Terraform takes over `cap-eval`'s access-control rule set (`databricks_access_control_rule_set.eval`), which requires `cap-ci` to hold `roles/servicePrincipal.manager` on `cap-eval`. Currently the bootstrap notebook only grants the admin `roles/servicePrincipal.user` on `cap-ci` (`run_as_rule`) and never grants `cap-ci` manager on `cap-eval`.

Update `ops/bootstrap.py`:
- Refactor `run_as_rule()` so it shares a general helper `sp_role(client, account, sp, sp_name, role, principal, who, label, write, rows, denied="")` that reads `accounts/{account}/servicePrincipals/{sp['application_id']}/ruleSets/default`, merges `principal` into `role` preserving all existing rules, writes back with etag retry (up to 3 attempts on `ResourceConflict` / `Aborted`), and emits `ALREADY` / `TODO` / `DONE` rows.
- When `denied` is empty, `PermissionDenied` on read or update raises `Stop` (existing behavior for `cap-ci`). When `denied` is non-empty, `PermissionDenied` on read or update emits a `FIX` row with `denied` as the fix instructions instead of stopping.
- Add `eval_manager_rule(client, account, ci, eval_sp, write, rows)` granting `roles/servicePrincipal.manager` to `f"servicePrincipals/{ci['application_id']}"` (`who="cap-ci"`, `label="manages cap-eval"`) on `cap-eval`, with a non-empty `denied` FIX message when the admin cannot read or modify `cap-eval`'s rule set (e.g. after Terraform takes it over or for an adopted SP).
- Call `eval_manager_rule(...)` from `identities(...)` right after `run_as_rule(...)`.

## Interface
- **Step name and order:** emit step `"manages cap-eval"` immediately after `"run as"` in the identities step list.
- **Principal and role:** add `f"servicePrincipals/{ci['application_id']}"` under role `"roles/servicePrincipal.manager"` on `cap-eval`'s rule set, preserving all existing roles and principals.
- **Exact row details and results:**
  - `"run as"` detail: `"you hold roles/servicePrincipal.user on cap-ci"`.
  - `"manages cap-eval"` detail: `"cap-ci holds roles/servicePrincipal.manager on cap-eval"`.
  - `"manages cap-eval"` result is `"DONE"` when added, `"ALREADY"` when already present (no writes), `"TODO"` in `check` mode when missing (no writes), and `"FIX"` (without stopping the run) when reading or updating `cap-eval`'s rule set raises `PermissionDenied`, with `row["fix"]` mentioning both `"Terraform's"` and `"main.tf"`.

The repository is in /app.
