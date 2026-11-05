# Evidence: is the quickstart ready for a fresh workspace? (2026-11-04)

Before the first clean-room install, the install order in `docs/quickstart.md` was checked against how the kit's own workspace was
actually built. That workspace grew from spikes, so several objects that a fresh install has to create were made by a person before
`cap-ci` existed, and the order had never been exercised. Four things would have failed in a fresh workspace.

## What would have broken
| Step | What fails | Why the kit's own workspace never saw it | Fix |
|---|---|---|---|
| 3 (`bundles/core`) | The Lakebase role for `cap-ci`: `role with that name already exists` | A developer created `cap-tfstate`, so `cap-ci` was not its creator and needed a role. Whoever creates a project gets a role (`DATABRICKS_SUPERUSER`) automatically. | The role moved to the `dev` target's own `resources`; other targets rely on the creator's role. |
| 4 (Terraform) | Tables and grants in `cap_evals`, on the volume `cap_evals.harbor_runs` and on `cap_images`: none exist yet | `cap_evals` and `harbor_runs` came from `bundles/evals` (step 5), and no bundle created `cap_images`; all three were made by the developer early on | All three are in `bundles/core` now (step 3). |
| 4 (Terraform) | `databricks_grant.catalog_ci` revokes the `CREATE SCHEMA` the admin grants in step 1 | `cap-ci` never created a schema in the kit's workspace: every `cap_*` schema there is developer-owned | `catalog_ci` lists `CREATE_SCHEMA`. |
| 6 and 8 | Developers can't call the org services | Terraform granted `EXECUTE` only to `cap-probe` and `cap-eval`; the developer owns the services in the kit's workspace, which hides it | New variable `model_service_users`: `USE_SCHEMA` on `cap_gateway`, `EXECUTE` on each live service (the kill switch drops these too), and `USE_CATALOG` for them and the readers (`catalog_users`). |

The quickstart also used `P="--profile …"` and then `$P`, which zsh (the macOS default shell) passes as one argument (`unknown flag:
--profile …`); it now exports `DATABRICKS_CONFIG_PROFILE`.

## Checks
- **Lakebase creator role:** a scratch project `cap-scratch-rolecheck` created by the developer had one role, `austin-choi`
  (`postgres_role` = the creator, `DATABRICKS_SUPERUSER`). Creating a second role for the same identity returned `role with that name
  already exists`. The project was deleted afterwards; `cap-tfstate` was never touched. The CLI's `create-role` has a
  `--replace-existing` flag for this case; the bundle resource doesn't use it.
- **Who created the kit's objects:** `cap_evals`, `cap_gateway`, `cap_obs`, `cap_traces`, `cap_skills_beta`, `cap_images` and the
  `harbor_runs` volume are owned and were created by the developer (2026-10-30 to 11-02). The trace tables of both experiments were
  created in the same second as their experiment, so `bundles/core` creates them in step 3 and Terraform's grants on them in step 4 hold.
- **The fixes leave the kit's workspace unchanged:** `bundles/core` plans 0 changes with the role under the `dev` target. Terraform plans 5
  to add, 1 to change, 0 to destroy (`CREATE_SCHEMA` for `cap-ci`; the developer's catalog, schema and three service grants). Moving the
  three objects into `bundles/core` needs the kit workspace's bundle state moved with them (unbind from `bundles/evals`, bind into
  `bundles/core`) before the change deploys; without it, `bundles/evals` would plan to delete the schema and the volume.
- **Applying #84 in the kit's workspace** (run `41932624336`): `CREATE_SCHEMA` for `cap-ci` and the developer's catalog and schema grants
  applied; the three `EXECUTE` grants on the services failed with `Principal 'cap-ci' does not have MANAGE on MODEL_SERVICE`. There the
  developer owns the services (gap 46's development exception), and catalog `MANAGE` doesn't extend to them. So the kit workspace's
  `model_service_users` is empty (the owner needs no grant); in a fresh install `cap-ci` owns the services and can grant on them. The same
  limit would stop a kill-switch apply from revoking `cap-probe`'s and `cap-eval`'s grants there (not tried).
- **Pre-flight checks** (`docs/prerequisites.md`): every command ran read-only against the kit's workspace in zsh and bash; a model
  that doesn't exist reports `MISSING`.
- **Value swap** (quickstart step 2): run on scratch copies of `config/dev` and the three `policies/*/dev` folders in zsh and bash; no
  dev value is left, and the JSON and TOML files still parse.

## A newcomer's pass through the quickstart
Reading the merged quickstart as someone new to the kit turned up two commands that would have failed and several steps that needed
knowledge the page didn't give:
- **Two commands would have failed.** Step 3 left the shell in `bundles/core`, so step 4's `cd infra/terraform/workspace` would fail,
  and step 5 would then run from the Terraform folder. Every command now runs from the repository root (subshells,
  `terraform -chdir=`). Step 6's eval check ran the default suite, whose tasks start from images that exist only in the kit's own
  registry; it is now the oracle on `suites/customer.yaml` (no custom images, no model tokens).
- **What a newcomer had to work out alone:**
  - the account ID, workspace ID and warehouse ID (now lookup commands);
  - carrying the values into the second terminal of step 3 (now one values file, `~/cap-values.sh`, sourced in both);
  - hand-editing the tfvars and three YAML targets (now generated from the values file);
  - `eval_warehouse_id` (now a `lookup` by name);
  - pausing the canary, mentioned only after the deploy (now set in the target);
  - minting `cap-ci`'s secret without CI.

The new commands were checked against the kit's workspace (2026-11-04), with a throwaway target `cleanroomcheck` carrying its own values:
- **Lookups:** step 0's workspace and account ID lookups return `7474652013941669` and the account's ID. Step 1's line writes one
  `export CAP_<NAME>_APP_ID=… CAP_<NAME>_ID=…` per SP.
- **Pre-flight block:** taken verbatim from `docs/prerequisites.md`, it gives the expected answers.
- **Lakebase host:** step 4's query returns the state project's host.
- **Generated targets:** step 2's commands in zsh and bash give the same files. All three targets pass `bundle validate --strict` as
  `cap-ci`. The rendered core target declares no Lakebase role and all seven schemas plus the volume; the evals target resolves
  `eval_warehouse_id` to the `cap-evals` warehouse and pauses the canary.
- **Generated tfvars:** Terraform (local backend, in a scratch copy) loads it with the swapped `config/cleanroomcheck/` files, three live
  services and `catalog_users` = the one developer.
- **JSON bodies:** all four parse.

`bundle validate` created empty `files` folders for the throwaway target, which were deleted.

## An experienced admin's review (2026-11-05)
An independent read of the docs as a Databricks admin new to the kit (read-only, checking claims against the code):
- **Teardown would have failed:** `terraform destroy` removed `cap-ci`'s own catalog and schema grants (`catalog_ci`, `obs_ci`,
  `gateway_ci`, `evals_ci`) before the core destroy needed them. They now leave Terraform's state with the protected resources, and the
  admin removes them last.
- **Unclear or missing:**
  - the docs disagreed on catalog ownership versus grants;
  - nothing said who may make step 1's grant;
  - `KIT_ENV=dev` collided with the kit's own folders, and re-running a copy nested folders;
  - the kit's `dev` target is each bundle's default;
  - there was no list of who gets which privileges or what changes workspace-wide;
  - there was no word on running costs;
  - the eval objects are created even when evals are skipped;
  - the state schema name doesn't follow `KIT_ENV`;
  - secret expiry and deletion weren't covered;
  - dashboard viewers need `CAN USE` on the warehouses;
  - egress to GitHub and the Terraform registry was missing;
  - step 8 didn't say which files go where, and the `ug` install was missing.

  All are addressed in the quickstart and prerequisites.
- **Running cost found while answering it:** the five usage alerts query their warehouse 216 times a day (four every 30 minutes and one
  hourly, staggered 5 to 10 minutes apart). In the last day they were 215 of about 230 queries on the kit workspace's Small serverless
  warehouse (10-minute auto-stop), which averaged 146.5 DBU a day over the past week. `cap-evals` averaged 16.6 and `cap-tfstate` 0.1 DBU a
  day (`system.billing.usage`, 7 days to 2026-11-05).
- **Checks after the rewrite:**
  - all 32 `databricks` subcommands and flags in the docs exist in CLI 1.23 (`-h`);
  - step 2 run in zsh and bash on scratch copies gives identical files, every required bundle and Terraform variable is set, and the real
    checkout was unchanged;
  - all four JSON bodies parse.

## Kit-wide sweep (2026-11-05)
Two more independent reviews, one of the bundles and eval code, one of Terraform, config, policies, clients and CI. Their findings were
checked before anything changed.
- **Fixed in code:**
  - The five usage alerts ship paused (`alert_pause_status`, Austin: "Ship them paused"); dev's plan changes only their `pause_status`.
  - The image publisher grants take their `count` from the variable, not from the data source. `terraform import` doesn't read data
    sources, so the import below failed with "count value depends on resource attributes that cannot be determined until apply". The
    change plans no changes in the kit's workspace.
- **Checked and documented:**
  - **Importing an already published coding-agent config:** `terraform import` with
    `{"id": "/api/ai-gateway/v2/coding-agent-configs/<id>", "path": "/api/ai-gateway/v2/coding-agent-configs"}`. Run in a scratch copy
    with a local state against the kit's workspace (reads only), it succeeded, and the targeted plan updated the body in place, dropping
    only server-set fields. The overwrite wasn't applied.
  - **New pre-flight checks:** 11 (the admin email is a workspace user; the alert subscriptions, the Genie space and the review queue
    need one), 12 (the Genie MCP service), 13 (the alerts and Genie APIs). All three ran against the kit's workspace, and a nonexistent
    user returns 0.
  - **Toolchain:** the Codex pin in `docs/toolchain.md` was 0.165.0 while every file uses 0.166.0; it also cited a nonexistent
    `policies/claude/version.json`. Both corrected.
  - **Quickstart:**
    - the plan file now goes to `$HOME`, not into the repository;
    - `cap-ci` becomes manager of `cap-eval` in step 1;
    - excluded `sandbox_failed` trials are called out in step 6;
    - the CI bullets name the runner label, `PUBLISHER_CLIENT_ID`, `bundles.yml`'s missing `-t`, the client image's `dev` policy
      copies, the probes schedule and Lakebase port 5432;
    - the freshness alert's first firing on an empty table is noted.
  - **Other docs:** the egress rows add the Ubuntu archive. `state-owner.sql` and the README say it's needed only with more than one
    Terraform identity.
- **Confirmed fine:**
  - The kit workspace's `cap-evals` experiment was created by the bundle (`m1-evals-bundle.md`), and its trace tables and views appeared in
    the same second, so a fresh install's step 3 creates what step 4 grants on.
  - Lakebase creates a project with a `production` branch and a `primary` endpoint.
  - Terraform 1.17.1 is what CI runs.
- **After the changes:**
  - all 36 `databricks` commands and flags in the docs exist in CLI 1.23;
  - the documented pre-flight block runs in zsh;
  - step 2 in a scratch copy covers every required variable;
  - all three generated targets pass `validate --strict` as `cap-ci`, with the five usage alerts paused, `eval_warehouse_id` resolved
    and the canary paused;
  - the JSON bodies parse.
- **Left as they are (not quickstart blockers):**
  - `cap-eval` shares the per-user rate limit across concurrent runs;
  - one runtime token per Harbor run (long customer-suite runs completed in the kit's workspace);
  - `cap.env=dev` in trace attributes;
  - a dev session ID in the Genie space's sample question;
  - `/tmp/harbor-jobs`;
  - silent fallbacks in `integrity.py` and `quality.py`;
  - `kit_commit` naming HEAD rather than the working tree.
- **During these tests the step-2 commands twice wrote into the real checkout as well as the scratch copy** (cause not found; the stray
  files were removed each time and never committed). Step 2 is now tested only through a script that refuses to run outside a scratch
  folder.

## Not checked
The teardown (quickstart section 10) and the new-`cap-ci` path in section 9 are written from the APIs' behaviour, not run: running them
in the kit's own workspace would remove it.
