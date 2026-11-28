In `ops/bootstrap.py`, Terraform takes over `cap-eval`'s access-control rule set (`databricks_access_control_rule_set.eval`), which requires `cap-ci` to hold `roles/servicePrincipal.manager` on `cap-eval`. Currently the bootstrap notebook only grants the admin `roles/servicePrincipal.user` on `cap-ci` and never grants `cap-ci` manager on `cap-eval`.

Update `ops/bootstrap.py` so the identities step also ensures `cap-ci` holds `roles/servicePrincipal.manager` on `cap-eval`'s access-control rule set (preserving all existing rules and retrying etag conflicts). Keep existing `PermissionDenied` stop behavior for `cap-ci`, but if the admin cannot read or update `cap-eval`'s rule set (for example, after Terraform takes it over or for an adopted SP), emit a `FIX` row instead of stopping.

## Interface
- **Step name and order:** emit step `"manages cap-eval"` immediately after `"run as"` in the identities step list.
- **Principal and role:** add `f"servicePrincipals/{ci['application_id']}"` under role `"roles/servicePrincipal.manager"` on `cap-eval`'s rule set, preserving all existing roles and principals.
- **Exact row details and results:**
  - `"run as"` detail: `"you hold roles/servicePrincipal.user on cap-ci"`.
  - `"manages cap-eval"` detail: `"cap-ci holds roles/servicePrincipal.manager on cap-eval"`.
  - `"manages cap-eval"` result is `"DONE"` when added, `"ALREADY"` when already present (no writes), `"TODO"` in `check` mode when missing (no writes), and `"FIX"` (without stopping the run) when reading or updating `cap-eval`'s rule set raises `PermissionDenied`, with `row["fix"]` mentioning both `"Terraform's"` and `"main.tf"`.

The repository is in /app.
