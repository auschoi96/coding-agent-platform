# M17 Phase 0: can the install run from the workspace with no stored secret? (2026-11-20)

M17 (`docs/plan.md`) moves the install off the admin's laptop. A bootstrap notebook runs as the workspace admin, and a deploy Job runs
the bundles and Terraform as `cap-ci` on serverless. This file records the spikes behind that design, and the first change it led to:
`ci_client_secret` is now an ephemeral Terraform variable.

## S-A, the deploy Job (dev half, plan only)
**What ran.** A one-time serverless Job as `cap-ci` (run `449098836569409`) did these steps:
- downloaded the CLI and Terraform at their pinned versions;
- authenticated both with the Job's own runtime token from the SDK (`w.config.authenticate()`), passed through the subprocess
  environment;
- ran `bundle plan` for `bundles/core` and `terraform plan` for `infra/terraform/workspace` against the real state;
- waited 65 minutes and checked the token again.

Nothing was deployed or applied. For the plan only, the `restful` provider authenticated with the runtime token, as an ephemeral
bearer-token variable, instead of `cap-ci`'s client secret.

| Check | Result |
|---|---|
| Identity | `cap-ci`, user name = its application ID |
| Downloads | CLI 1.26.0 (17.5 MB, 0.3 s) and Terraform 1.17.1 (38.2 MB, 0.2 s), both matching their published SHA-256 |
| `bundle plan -t dev` (core) | 0 to add, 0 to change, 0 to delete (1.6 s). The bundles use the direct engine: cap-ci's `.bundle/cap-core/dev/state` holds `metadata.json`, `deployment.json` and `resources.json`, and no `terraform.tfstate` |
| Lakebase state credential | minted as `cap-ci`; a JWT that expires after 3,599 s |
| `terraform init -lockfile=readonly` | both providers from the registry, checked against the lock file (3.3 s) |
| `terraform plan -detailed-exitcode` | exit 0, "No changes" (7.6 s), with `restful` on the runtime token |
| Credentials in the saved plan | neither the token nor the Lakebase password appears in any member of the saved plan, in `.terraform/terraform.tfstate` or in `terraform show -json` |
| Runtime token lifetime | not a JWT; in this one run it still worked after 65 minutes, and the SDK returned the same token |

Every step before the wait took 19 seconds. Only plans were timed, not applies (clean room 3's Terraform apply took about 7 minutes).
The plans take seconds; what's left of an install's time is the applies and the waits for previews and grants.

A Manager of a service principal can't name it as a Job's `run_as`; that needs `roles/servicePrincipal.user`. The spike was
submitted as `cap-ci` itself.

## The change in this PR: `ci_client_secret` is ephemeral
`infra/terraform/workspace/variables.tf` marks `ci_client_secret` `ephemeral = true` (Terraform 1.10 and later; the kit pins 1.17.1).
Terraform then never writes it to a saved plan or to state. Clean room 3 found the earlier behaviour: the saved plans in `$HOME`
held `cap-ci`'s secret unencrypted (a saved plan is a zip anyone can `unzip`), mode 644. Applying a saved plan now needs the variable set again;
`docs/quickstart.md` step 4 runs plan and apply in the same shell with `TF_VAR_ci_client_secret` exported. Terraform 1.17.1
refuses a saved-plan apply without the value ("Ephemeral variable must be set for apply", `internal/backend/local/backend_apply.go`
at tag `v1.17.1`) and takes it from `TF_VAR_`.

CI sets the variable for the whole workflow (top-level `env` in `terraform-workspace.yml`). dflook's apply
(`dflook/terraform-github-actions@dd5fb128`, v3.1.2, `image/entrypoints/apply.sh`) plans, compares the plan text with the approved
one, and applies that plan in the same container step, so the value is there for both. Marking the variable ephemeral doesn't change
the plan text.

**Proof, on dev, as `cap-ci`, from this branch:**
- `terraform plan -detailed-exitcode -out` exits 0 with "No changes";
- `terraform show -json` of the saved plan lists 29 variables, and `ci_client_secret` isn't one of them.

The spike above showed the same for an ephemeral token variable, member by member.

## Other findings
- **Pre-flight check 2, preview titles.** `databricks workspace-settings-v2 list-workspace-settings-metadata` gives every preview
  key's display title, so the checks can print what the Previews page shows:

  | Key | Previews page title |
  |---|---|
  | `ai_gateway_ga_ws` | Unity AI Gateway |
  | `unity_gateway_managed_config` | Unity Gateway Managed Configuration |
  | `unity_ai_gateway_service_policies` | Unity Gateway Service Policies |
  | `genie_uc_skills` | Unity Gateway skills in Genie |
  | `agent_monitoring` | Production Monitoring for MLflow |
  | `governed_vibe_coding` | Governed agentic app-building |

- **Catalog dropdowns.** In the dev workspace, a catalog dropdown in the bootstrap prototype (scratch, not in the repo yet) failed with
  `TooManyDefaultChoices` (more than 1,024 catalogs, the limit). The prototype now offers only the catalogs the admin owns, and
  the real bootstrap (M17 PR-4) will do the same.
- **Reading an imported release.** The same prototype read an imported release from serverless through the Workspace export API, one
  file at a time, and every file matched its SHA-256 in the release's MANIFEST.

## S-D, approval integrity (2026-11-27, `harness-sandbox-test`)
**The question:** PR-2b's approvals table proves an approval's author from Delta history, not from a column the writer sets (M17
plan, "Approvals"). Does that hold for the command center's OBO writes, and can cap-deploy check it at apply time?

**The setup** (all scratch, removed afterwards):
- schema `cap_scratch_m17`, created by API;
- a table with `delta.enableChangeDataFeed` and `delta.appendOnly`, created as the admin;
- a throwaway app `cap-scratch-sd` (Python and Flask, user scope `sql` only, never committed). It sent statements both with the
  signed-in user's forwarded token (OBO) and as its own service principal;
- a second table for the tamper checks.

**Results:**
| # | Check | Result |
|---|---|---|
| P1 | An OBO INSERT's author in `DESCRIBE HISTORY` | The signed-in admin (`userName` and `userId` 3275534733162887), not the app SP |
| P2 | A row's commit | Row tracking is on by default (`DESCRIBE DETAIL` lists `delta.enableRowTracking: true` and the `rowTracking` feature), so `_metadata.row_commit_version` names each row's commit: 1, 2, 2 for one insert and a two-row insert, matching `table_changes`. A forged `claimed_by` column held another name: a column proves nothing |
| P3 | The app SP with no grants | Refused (`INSUFFICIENT_PERMISSIONS`, no USE CATALOG) |
| P4 | appendOnly | UPDATE and DELETE refused (`DELTA_CANNOT_MODIFY_APPEND_ONLY`). The owner's `SET TBLPROPERTIES (delta.appendOnly = false)` then a DELETE both succeed, and both show in history as `SET TBLPROPERTIES` and `DELETE` |
| P5 | Group checks in SQL, under OBO | `current_user()` is the admin. `is_member()` answers for workspace groups (`admins` true); `is_account_group_member()` for account groups (`account users` true, `admins` false). This is a write-time guard only: at apply cap-deploy runs as cap-ci |
| P6 | Reading history | The table's owner reads `DESCRIBE HISTORY` and `_metadata` through the Statement API. Here that was the admin; cap-ci, as the table's owner in production, is inferred |
| P7 | The author's group at apply time | Through workspace SCIM, which a workspace admin (cap-ci) reads: `GET /api/2.0/preview/scim/v2/Users/{userId}?attributes=groups` listed the scratch group as `direct`; `GET /api/2.0/preview/scim/v2/Groups/{id}?attributes=members` lists members; Austin's `$ref` read `Users`. That a service principal member reads `ServicePrincipals` comes from the SCIM schema: none was in the group |
| P8 | A service principal as author | With MODIFY granted, the app SP's insert is history version 3 with `userName` its application ID and `userId` its SCIM ID (77203398243897). SCIM finds that ID under `ServicePrincipals` (filter `applicationId eq …`) and not under `Users` |
| P9 | Tampering beyond appendOnly | `RESTORE` shows as RESTORE, and its resurrected rows keep their **old** row version, so their old author. `CREATE OR REPLACE … DEEP CLONE` keeps the UC and Delta table IDs, adds CLONE, and gives its rows the clone's version. DROP and recreate gives new IDs (UC `ae13941d…` → `a9cc3b43…`) and history starts again at 0 |
| P10 | Retention | Predictive optimization is ENABLED (inherited from the metastore), with no retention overrides: the log keeps 30 days and removed files 7. `table_changes` for old versions needs files that OPTIMIZE then VACUUM remove. A rewrite keeps a row's commit version only while row tracking is **enabled**: the Delta protocol's "Row Commit Versions" (`delta-io/delta/PROTOCOL.md@6a62fd8`) says writers should preserve a copied or restored row's version (each commit's `delta.rowTracking.preserved` tag says whether it did), and that they can't when the feature is only supported. No rewrite happened here to observe |

**Limits:**
- the workspace has no account groups assigned besides `account users` (P5 read it as true), and SCIM listed only `admins` and
  `users`. So neither an account group assigned to the workspace nor `indirect` (nested) membership was seen in SCIM;
- no platform maintenance commit (OPTIMIZE, VACUUM, ANALYZE) appeared on the young tables, so their history shape isn't recorded
  yet;
- cap-ci's own reads (history, SCIM) are inferred from its ownership and its admins membership, not run as cap-ci;
- the OBO path tested was a throwaway Flask app forwarding the user's token, not the command center's own AppKit `asUser` path.
  It's likely the same platform mechanism, but it wasn't that path;
- the production table's creation shape wasn't tested. The kit's append-only tables are made by the provider's
  `databricks_sql_table` as `CREATE OR REPLACE TABLE` run by cap-ci, not the spike's plain `CREATE TABLE`.

**Cleanup**, each step read back:
1. the app SP's USE_CATALOG, USE_SCHEMA and table grants revoked;
2. the app deleted (its SP gone from SCIM) and its source folder deleted;
3. the scratch group deleted;
4. `cap_scratch_m17` dropped with its two tables.

4a's install is untouched.

**Rules for PR-2b's design:**
1. **The author:** history's `userId` for a row's `_metadata.row_commit_version` must resolve under SCIM `Users`. Any service
   principal is refused, cap-ci included, since it joins `admins` at bootstrap and owns the table (P8).
2. **The approver group:** a workspace group `cap-approvers-<env>`, which the bootstrap makes, and never `admins`.
   - **Direct membership only, read at apply time** through SCIM (P7). A nested group can't widen it silently, since `indirect`
     membership wasn't tested.
   - Membership at approval time (P5's `is_member()`) is a guard, not the proof.
3. **History must be clean** over the retained history, which reaches past the oldest unexpired approval, plus the table's current
   properties. "Since creation" can't be read after the log's 30 days, and an approval older than 24 h is dead anyway (the plan
   keeper's refinement of the owner's wording).
   - **Version 0 is the creation,** whatever its operation (the provider's is `CREATE OR REPLACE TABLE`).
   - **Every later commit** must be WRITE, or a platform maintenance operation once its shape is confirmed. Anything else is
     refused: RESTORE, CLONE, SET TBLPROPERTIES, DELETE, UPDATE, MERGE, a later REPLACE, TRUNCATE, ALTER and protocol upgrades
     (P4, P9). A later replace keeps the table ID (P9), so the operation name alone can't tell it from the creation.
   - **Pin** the UC `table_id` in the install record, so a recreated table is refused.
   - **Require** `delta.appendOnly = true` and `delta.enableRowTracking = true`, and `delta.rowTrackingSuspended` absent or false,
     on the pinned table at every check (P4, P10; the protocol says not to set the last with row tracking enabled).
4. **Read the author from `_metadata.row_commit_version` plus history,** never `table_changes`. It's sound only while row tracking
   is enabled (rule 3). A predictive OPTIMIZE then shouldn't move a row's version (the protocol's "should"). If one does, the
   author resolves to the maintenance identity and rule 1 refuses the approval: a false refusal, not a forgery (P10).
5. **An approval expires in 24 hours** from its commit's `timestamp` in history, never a column (P2), well inside the 30-day
   history, and binds to the plan envelope's hash (the M17 plan).
