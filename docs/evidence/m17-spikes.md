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

## M7 spikes a-d: the command center's writes (2026-11-29, `harness-sandbox-test`)
**The questions** (the M7 design note, approved by the owner): can cap-admin's AppKit server insert an approval as the signed-in person,
read drafted change sets, and start cap-deploy's runs as its own service principal, and what would those run rights let it do beyond
plan and apply?

**The setup** (all scratch, removed afterwards; the owner's GO under Austin's "we should start this next part"):
- schema `cap_scratch_m17`, created by API, holding:
  - table `m7_history` (appendOnly; one row inserted by the admin from the CLI);
  - volume `m7_changes`, with `a/change.json` and `b/change.json`;
- a throwaway app `cap-scratch-m7`: cap-admin's tracked files from main (`0f7589d`), plus one route file, never committed. User scope
  `sql` only. The admin opened it and clicked once;
- the app's service principal holding USE CATALOG, USE SCHEMA and SELECT on `m7_history`, and CAN_MANAGE_RUN on the scratch Job;
- a scratch Job `cap-scratch-m7-job` (owner and run-as: the admin), whose one task prints its parameters. Its parameters were `mode`
  and `dry_run`, like cap-deploy's.

**Results:**
| # | Check | Result |
|---|---|---|
| a1 | An INSERT inside AppKit's `appkit.asUser(req).run()`, through `/api/2.0/sql/statements` | Committed as the admin: `DESCRIBE HISTORY` version 2 is a WRITE by the admin's `userName` and `userId`, the same as the CLI insert at version 1. This closes S-D's one gap: it was AppKit's own path, not a forwarded token |
| a2 | The same INSERT as the app SP, holding SELECT only | Refused: `PERMISSION_DENIED: … does not have INSERT` |
| a3 | History read by a principal that isn't the table's owner and holds only SELECT (the app SP) | `DESCRIBE HISTORY` and `_metadata.row_commit_version` both read. So an approvers-group member, with SELECT and MODIFY, can show an approval's author from history |
| b | OBO `LIST '/Volumes/…/'`, `LIST` of a folder, and `read_files(…/*/change.json, format => 'text', wholeText => true)` | All three worked with the `sql` scope alone: no `files` scope needed to list and read drafted change sets |
| c1 | The app SP with CAN_MANAGE_RUN: `jobs/list`, `jobs/get`, `runs/list`, `runs/get-output` | All read |
| c2 | Its `run-now` with `job_parameters` | Started (run `342609933259144`), with the parameters it sent |
| c3 | Its `jobs/reset`, `jobs/update` and `PATCH /api/2.0/permissions/jobs/<id>` | All 403: "does not have Admin" for reset and update, "does not have Manage" for the ACL. It can't change the Job's spec, its defaults or who may run it |
| c4 | Its `runs/repair` of the admin's own finished run (mode remove, dry_run true), with `job_parameters` dry_run false | **Succeeded** (repair `37812355664944`). The repaired task ran with `--dry-run false` |
| c5 | `creator_user_name` | **The Job's run-as identity, not whoever started the run.** The app SP's run-now read the admin, the scratch Job's run-as. cap-deploy's apply run `282930062425793`, which the admin started from the notebook, read cap-ci's application ID. `trigger` is ONE_TIME either way, and runs/get names no caller |
| c6 | runs/get of the repaired run | `job_parameters` still read the original dry_run true. `repair_history` (ORIGINAL, then REPAIR) appears only with `include_history=true` |
| d | `apps create-update` with user scopes `sql` + `jobs`, `sql` + `files`, `sql` + `files.files` | `jobs`: "not a valid scope", as in M11. `files` and `files.files`: accepted. The app went back to `sql` alone |

**What it means for M7** (the owner's decisions, 2026-11-29):
- **The approval:** the app inserts it as the person, inside `asUser`. The app's SP holds no grant on `cap_obs`, and apply refuses an
  SP's row anyway (S-D P8).
- **The reads:** change sets through OBO SQL (`LIST`, `read_files`). The Approved badge reads its author from history.
- **Run rights:** the app SP holds CAN_MANAGE_RUN on `cap-deploy-<env>`. That's enough to start and repair runs, never to change the
  Job.
- **The guard can't use `creator_user_name`** (c5), so the design note's creator rule is replaced by two rules. Bootstrap, remove and
  approvals-table refuse unless:
  1. the Job's direct ACL is exactly the owner's IS_OWNER. The notebook revokes the app's CAN_MANAGE_RUN before it starts one of those
     runs, and grants it back only after a success it read back. Remove never grants it back;
  2. the run has no REPAIR in its `repair_history` (c4).
- **Why not the parameter check:** cap-deploy's existing check (the run's parameters equal the process's) isn't relied on against a
  repair, because runs/get keeps the parameters from before the repair (c6).

**Cleanup**, each step read back:
1. the app SP's three grants revoked;
2. the app deleted, and its service principal gone from SCIM;
3. the Job deleted, and its folder in the admin's home;
4. the table dropped, the volume deleted, then `cap_scratch_m17` deleted.

4a's install is untouched.

## M7's `files.files` in a volume: can the signed-in user's token write where the app's own principal can't? (2026-11-29, `harness-sandbox-test`)
**The question** (agy's S6b, through the owner): with `files.files` in an app's user scopes, can a route call the Files API as the
signed-in user, inside AppKit's `asUser`, and write a file into a volume the app's service principal holds no grant on? The answer
decides whether S6b's upload needs a volume grant for cap-admin's principal.

**The setup** (all scratch, deleted afterwards): schema `cap_scratch_m17` and volume `scratch_vol`, made through the API (never SQL,
which sets the schema's owner property); a throwaway AppKit app `cap-scratch-files` (cap-admin's tracked files from main, plus one
route file, never committed), user scopes `sql` and `files.files`; the app's service principal with no grant on the schema or the
volume (read back: none). The admin made the volume and holds catalog MANAGE. The route PUTs `obo-check.txt` (7 bytes, `obo-ok`), GETs
it, DELETEs it and GETs it again, once as the app's own principal (outside `asUser`) and once inside `asUser`. It returns status codes
and the first line of an error, never a header or a token.

**The result:**
| Call | The signed-in user (`asUser`) | The app's own principal |
|---|---|---|
| PUT | **204** | **403** |
| GET | 400 | 400 |
| DELETE | 400 | 400 |
| GET after DELETE | 400 | 400 |

- **What it answers:** the user's token, with `files.files` in the app's user scopes, writes a file into a volume the app's principal
  has no grant on, and the same call as the principal is refused. S6b's upload needs no volume grant for cap-admin's principal.
- **What it doesn't answer:** GET and DELETE as the user. Their 400s aren't permission refusals (those are 403 or 404): the route
  appended `?overwrite=true` to every call, and only PUT takes it. Read back as the admin through the CLI, on the file the user's PUT
  left: a GET with it answers "Unexpected query parameters: overwrite", and a GET without it returns the file's bytes. The volume's
  listing showed the file at 7 bytes, exactly what the route sent. The app's log held only the route's truncated line ("{"), not the
  body, so the CLI read is the evidence for the cause. GET and DELETE as the user stay untested: the route was fixed locally and
  not redeployed.
- **Caveat:** the admin made the volume and holds catalog MANAGE. So this shows the mechanism (the user's own token writes, and the
  app's principal is refused), not that every admin can write to a given volume.

**Two defects in the first draft of the route (agy's snippet), for S6b's builder:**
1. The SDK client's option is `payload`, not `body` (`api-client.d.ts`).
2. A `payload` that isn't the SDK's own `ReadableStream` is `JSON.stringify`'d (`api-client.js:170-176`), so a `Buffer` goes up as
   JSON text. The route used the user's `Authorization` from `getExecutionContext().client.config.authenticate(headers)` and the
   global `fetch` instead, which sends real bytes. Put `?overwrite=true` on the PUT only.

**Cleanup**, each read back as gone: the app, its folder in the admin's home, its service principal, the volume and the schema (the
file went with the volume).
