# M17 PR-2a: cap-deploy (2026-11-22)

cap-deploy is the kit's deployer: a serverless Job, running as cap-ci, that deploys one environment from a hash-checked release
(PR-0, `docs/evidence/m17-release.md`). It's built in steps:
- **2a-1:** plan mode for the four bundles;
- **2a-1b:** an environment's inputs from a folder (`--config`), in place of `--kit-yaml`;
- **2a-2:** the Terraform stage;
- **2a-3a to 2a-3c:** bootstrap mode: 2a-3a the bundle deploy, core only (admin's bootstrap is 2a-3a-2); 2a-3b the Terraform apply;
  2a-3c the one-shot rule and the bootstrap entry point.

The code is in `ops/`, under the "kit operations" custom-code exception, with tests in `ops/tests` run by `ops-tests.yml`.

## PR-2a-1: plan mode for the bundles
`ops/cap_kit_ops/deploy.py`, run as python_wheel_task `cap_kit_ops` / `run` with `--release-zip`, `--release` (the anchor),
`--env`, optional `--stages`, and optional `--kit-yaml` (a new environment's, from the bootstrap; `--config` since PR-2a-1b). In
order:
1. **The unpack folder:** a new temporary folder, refused if it or any folder above it has a `.git`. DABs looks for `.git` by
   walking up (cli `libs/folders/folders.go` FindDirWithLeaf, `libs/git/info.go`, v1.26.0), so a release inside a checkout would
   record that checkout's commit and branch.
2. **The release:** unpacked and checked against the anchor by the package's own `build_wheel.py`. Then refused if its COMMIT isn't
   the one the wheel was built for, or if its `evals/harbor/build_wheel.py` isn't byte for byte that vendored copy (one verifier).
3. **kit.yaml:** `--kit-yaml`, if given, goes to `config/<env>/kit.yaml`, after the check. kit.yaml never ships in the eval wheel.
4. **Tools:** the CLI 1.26.0 and Terraform 1.17.1 from their official zips, each checked against the SHA-256 in
   `cap_kit_ops/tools.json`. Those are the values in the vendors' `SHA256SUMS`, and spike S-A downloaded both on serverless. A test
   keeps the versions equal to `config/dev/client.json`'s CLI and the workflows' `terraform_version`.
5. **Bundle values:** `terraform console` on `modules/bundle-vars`, with `-var kit_commit=<COMMIT>`, gives the problems, values,
   target and host. Any problem refuses the run.
6. **Identity and host:** the run's identity must be kit.yaml's cap-ci, and its workspace (from the Job's own SDK config) kit.yaml's
   `workspace_host`.
7. **The bundles:** for core, admin, telemetry and evals, in that order whatever `--stages` says, `bundle validate --strict`, then
   `bundle plan -t <target>`.
   - Each command's whole environment is an allowlist:
     - PATH: the tools, and the Job's Python, because the evals plan builds its wheel with `python3`;
     - HOME and the host;
     - the Job credential's current token, with `DATABRICKS_AUTH_TYPE=pat` and `DATABRICKS_CONFIG_FILE=/dev/null`;
     - vendor telemetry off: `DATABRICKS_CLI_DISABLE_TELEMETRY=1` (CLI 1.26.0 otherwise uploads to the workspace's telemetry
       endpoint, `libs/telemetry`) and Terraform's `CHECKPOINT_DISABLE=1`;
     - that bundle's `BUNDLE_VAR_*`.

     Nothing comes from the Job's own environment.
   - The token is asked for again before each command. The SDK returns its cached token and refreshes it near expiry, and spike S-A
     saw one token last a 65-minute run.
   - The token never goes into argv, and an output line holding it is dropped before printing.
   - The CLI passes its environment, token included, to the evals bundle's wheel build. That runs `python3` on the verified tree's
     `build_wheel.py`, the same bytes as the vendored verifier, which makes no network calls.
   - A failed command stops the run, and the exit code is 1.
   - `bootstrap` mode is refused until PR-2a-3, and `apply` until PR-2b.

`ops/build_ops_wheel.py` builds the wheel from a verified release folder:
- `ops/cap_kit_ops/*`;
- `evals/harbor/build_wheel.py` as `cap_kit_ops/build_wheel.py`;
- the release's COMMIT.

Every file but COMMIT and the metadata is a file MANIFEST lists, read through `build_wheel.repo_files` in manifest mode. The same
release gives the same wheel. release.yml builds it from the verified release. Since PR-4a-1 it isn't published: the bootstrap
notebook builds it from the release it has checked (`docs/evidence/m17-bootstrap.md`).

### Tests (`ops/tests`, 24)
They run on a real release of this tree, and import `cap_kit_ops` from the unpacked wheel, so the verifier they run is the
package's own. The workspace, the CLI and the downloads are faked. They cover:
- the order and the commands;
- every command's exact environment keys, telemetry off;
- a token asked for before each command, never in argv;
- the Job's environment never leaking (`BUNDLE_VAR_kit_commit=""` and `DATABRICKS_CLIENT_ID` set in it);
- a failed command stopping the run with its token unprinted;
- the kit.yaml overlay;
- 9 refusals: bootstrap mode, a bad environment name, an unknown stage, a wrong anchor, another release's wheel, not cap-ci, another
  workspace, kit.yaml problems, a tool checksum;
- a `.git` above the unpack folder;
- a release whose `build_wheel.py` differs;
- a copy with no built commit;
- the verifier being the package's own and byte-identical;
- the plan summary, with the action names CLI 1.26.0 prints (`cmd/bundle/plan.go:98`, `bundle/deployplan/action.go`: create, update,
  resize, recreate, delete);
- the tool pins;
- the entry point's exit code;
- the wheel's files against MANIFEST, its determinism, and its refusal to build from a checkout;
- the real module read with the real `terraform console` from the unpacked release: dev's values, target `dev`, the dev host,
  `kit_commit` = the release's commit.

Runs:
- macOS (Python 3.12.5, Terraform 1.17.1): 24 pass.
- A local Ubuntu 24.04 container (Python 3.12.3): 23 pass. The module test skips, because that image's `terraform` is the kit-admin
  task's stub. The test probes for a working `console`, not only the version, because the stub answers the version check like
  Terraform 1.17.1.
- ops-tests.yml on the pull request installs the pinned Terraform, so all 24 run there (see the PR's checks).
- Ruff is 0.15.0, both pinned in CI and the one AGENTS.md names.

### On dev (plan only, as cap-ci, with Austin's yes)
**The anchor was computed locally.** No GitHub release exists yet, so `--release` was the hash the developer's checkout wrote for the
release of the commit. These runs prove the plumbing: the unpack, the check, the module, the identity and host checks, and the plans.
They don't prove the trust chain, which needs the value from a release page.

- **Staging.** As cap-ci (`~/.cap-dev/tmp/m17/ops-proof.sh`), the release zip and the wheel went to
  `/Workspace/Users/<cap-ci>/cap-scratch-m17-ops/` as workspace files (`format: RAW`; `AUTO` tried to unpack the zip as an archive).
  - The folder's ACL: cap-ci `CAN_MANAGE` (inherited from its home) and `admins` `CAN_MANAGE` (inherited). cap-eval
    (`6928a414…`) and cap-trial (`579e6b2f…`) have no entry, so no access.
- **Run 1**: commit `07313b6`, release `8249077c…` (704 files), Job `1096650627731761`, run `828875348839126`, task run
  `210353151054569`, `run_as` cap-ci, 39 s.
  - The identity is cap-ci. The release verified with commit `07313b6`, 704 files. The CLI 1.26.0 and Terraform 1.17.1 downloads
    matched their pins. Target `dev`.
  - Every validate passed. Plans:
    - core, admin and telemetry: 0/0/0 (21, 2 and 8 unchanged);
    - evals: 3 updates (`cap_harbor_codex`, `cap_harbor_regression`, `cap_harbor_terminus`), no delete or recreate.

    A cap-ci plan of the same tree shows those three updates are only `--kit-commit`, `a00089e` → `07313b6`, with the eval wheel
    unchanged.
  - No token in the output: 0 lines match `dkea`, `dapi…`, `eyJ…`, `Bearer …` or `DATABRICKS_TOKEN=`.
  - **The task still ended FAILED.** `run()` ended with `sys.exit(main())`, and the wheel task's runner (IPython) counts
    `SystemExit: 0` as a failure. Fixed: `run()` returns on success and exits 1 only on failure, as `cap_kit_evals.run` does. A test
    covers both paths.
- **Cleanup:** the scratch folder was deleted as cap-ci, and `workspace/get-status` no longer finds it.
- **Run 2: the proven commit.** Commit `1f47399` (the fix), release `cc8cf528…` (704 files), with Austin's yes again.
  - Run 1's folder had been deleted and checked first.
  - The staging, ACL and `run_as` checks were repeated: the ACL was again cap-ci and `admins` `CAN_MANAGE` (inherited), with no
    entry for cap-eval or cap-trial, and `run_as` was cap-ci.
  - Job `915328907420783`, run `662950384606456`, task run `1020860191097488`.
  - **SUCCESS** in 39 s, and the `done` line has `ok: true`. The release verified with commit `1f47399`, the CLI 1.26.0 and
    Terraform 1.17.1 downloads matched their pins, and every validate passed. Plans:
    - core, admin and telemetry 0/0/0;
    - evals 3 updates, no delete or recreate. A cap-ci plan of the same tree shows these are only the three harbor Jobs'
      `--kit-commit`, `a00089e` → `1f47399`.

    No token in the output: 0 lines match the patterns above.
  - The new entry-point test fails on run 1's `run()` (`SystemExit: 0`) and passes on the fix.
  - Cleanup: the folder was deleted, and `workspace/get-status` no longer finds it.
  - The proof wheel's package members (SHA-256, first 16 characters), which the PR head must reproduce:
    - `fac24a343a614894` `cap_kit_ops/__init__.py`
    - `89ec317cd8f586a3` `cap_kit_ops/build_wheel.py`
    - `30fb4ada62245a7e` `cap_kit_ops/deploy.py`
    - `afd0588f0c0e4b7d` `cap_kit_ops/tools.json`

    COMMIT and the version differ by construction.

## Before PR-2a-2: Terraform's restful provider takes a bearer token as well as cap-ci's secret
cap-deploy runs where no cap-ci secret exists: its Job holds only its own runtime token. The `restful` provider, which publishes the
coding-agent config as cap-ci, authenticated only with cap-ci's OAuth secret (`ci_client_secret`, ephemeral since #157).
- **The change:**
  - a new ephemeral, sensitive `ci_token` (default null), with a validation that exactly one of `ci_token` and `ci_client_secret` is set;
  - `ci_client_secret` defaults to null;
  - the provider uses `security.http.token` when `ci_token` is set, and `security.oauth2.client_credentials` otherwise.

  CI, the admin's machine and the quickstart keep the secret path as it was. Spike S-A ran the token path on a patched tree
  (`terraform plan` "No changes", no token in the saved plan, its local state or `show -json`).
- **Tests** (`tests/kit.tftest.hcl`, mock providers, Terraform 1.17.1, the pin): 44 pass (41 before). The three new runs:
  - `a_token_instead_of_the_secret_plans`;
  - `both_the_secret_and_a_token_are_refused`;
  - `neither_the_secret_nor_a_token_is_refused`.

  The validation reads two ephemeral variables, which 1.17.1 allows: a condition may reference other variables, and only error
  messages refuse ephemeral values (hashicorp/terraform `internal/configs/named_values.go` and `internal/terraform/eval_variable.go`
  at v1.17.1), so the message is static. The two refusal runs catch any later Terraform that differs.

  `terraform validate` passes against restful 0.25.2's real schema. At v0.25.2 `populateSecurity` treats a null `http` or `oauth2`
  as unset; with neither set it configures no auth, and with both set HTTP wins silently. Hence "exactly one" is enforced.
- **The plan:** the `security` block is provider configuration and changes no resource, so dflook's plan on the pull request runs the
  secret path for real against dev and must say "No changes". Any resource change there would mean the provider change touched
  something it shouldn't. The token path is proven by cap-deploy's Terraform stage on dev (PR-2a-2, run 3).

## PR-2a-2: the Terraform stage, plan mode
cap-deploy's stages are now core, admin, terraform, telemetry, evals, the quickstart's order (telemetry reads Terraform's views).
`--stages` picks among them, and the order never changes. The terraform stage, in `kit/infra/terraform/workspace`:
1. **The state's host:** the endpoint `projects/cap-tfstate/branches/production/endpoints/primary` (bundles/core's `tfstate.yml`),
   with its host read from `databricks postgres get-endpoint … -o json` → `.status.hosts.host` (SDK `EndpointHosts.Host`, the
   read-write host), never written down.
2. **Before each of init, plan and show,** a Lakebase credential (`generate-database-credential`, a 3599 s JWT), passed only as
   `PGPASSWORD`. Each command's environment:
   - the bundle commands' allowlist;
   - `TF_VAR_environment`;
   - `TF_VAR_ci_token` = the Job's token, the restful path from #170, so there's no `TF_VAR_ci_client_secret` at all;
   - `PG_CONN_STR=postgres://<cap-ci>@<host>:5432/databricks_postgres?sslmode=verify-full`;
   - a plugin cache in the work folder.
3. **`init -lockfile=readonly -backend-config=schema_name=cap_workspace_<env>`.** The override is always passed. versions.tf's
   `schema_name` is dev's, and without the override a run would read dev's state. The CLI's value wins over the block's (terraform
   `internal/command/meta_backend.go`, `configs.MergeBodies`, v1.17.1). The pg backend quotes the name (`pq.QuoteIdentifier`), so a
   hyphen in the environment's name is safe. A new environment's first init creates its schema, which needs `CREATE` on the
   database (4a).
4. **`plan -detailed-exitcode -lock-timeout=120s -out=<file>`:** 0 and 2 (changes) pass in plan mode, 1 fails the run.
5. **`show -json <file>`,** parsed and never printed (a plan's JSON holds the values it would write). It's counted per action, with
   every action Terraform names (`internal/command/jsonplan/plan.go` actionString, v1.17.1): no-op, read, create, update, delete,
   both replace orders, forget, and forget with create in both orders. Deletes, replaces and forgets are listed by address. An
   action not in that list stops the run.

cap-deploy's environment names follow Terraform's own rule (`^[a-z][a-z0-9-]*$`), so a name Terraform would refuse fails first.

### Tests (`ops/tests`, 30; 6 new)
- the stage order, admin → terraform → telemetry;
- init's schema override and read-only lock file;
- plan's detailed exit code, and every command in the workspace folder;
- each command's credential asked for afresh, and its environment: `TF_VAR_ci_token` = the Job's token, no client secret, the
  discovered host;
- no secret in argv or output, including an error line holding the credential;
- a plan with changes passes, and an error stops the run before telemetry;
- every action counted, and an unknown action refused;
- an endpoint without a host refused;
- a `show -json` that isn't JSON refused;
- an environment name with `_` refused.

### On dev (plan only, as cap-ci)
Run 3, with Austin's yes, after #170's main apply finished (2026-11-22: "No changes", 0/0/0; `clients/changes/` unchanged).
Acceptance:
- **State:** `terraform_state` is `ok: true` with the endpoint's host. The Job's own identity, cap-ci, reads `get-endpoint`; a
  check with the developer's profile doesn't prove that. The schema is `cap_workspace_dev`.
- **Terraform:**
  - `terraform_init` passes;
  - `terraform_plan` (`-detailed-exitcode`) shows `changes: false`, so it exited 0, not 2;
  - `terraform_summary`'s plan map is empty, or holds only `read` (a data source read during apply), and its destructive list is
    empty, recorded in full.
- **The bundles:** core and admin 0/0/0 before Terraform, and telemetry 0/0/0 after it (it reads Terraform's views). Evals shows
  only the three harbor Jobs' `--kit-commit` updates, from the deployed `a00089e` (#169 and #170 didn't redeploy the bundles) to
  this run's commit.
- No secret in the output. Only the plan's summary line is printed.
- The new environment line `DATABRICKS_AUTH_TYPE=pat` reaches the databricks provider 1.140.0 for the first time; S-A ran it without.

**Run 3, the proven commit.**
- Commit `f05e1c1`, release `6e99f1f8…` (704 files). Job `799670484286527`, run `203483802011989`, task run `329291319625917`.
- Submitted as cap-ci with `run_as` cap-ci. The run's identity, in its `start` line, was cap-ci.
- The scratch folder's ACL was again cap-ci and `admins` `CAN_MANAGE` (inherited), with no entry for cap-eval or cap-trial.
- No Terraform run was in progress before the submit.
- **SUCCESS** in 52 s, and `done` has `ok: true`:
  - **State:** `terraform_state` was `ok: true`, host `ep-plain-credit-d2la1t94.database.us-east-1.cloud.databricks.com`, schema
    `cap_workspace_dev`. The Job's own identity read `get-endpoint`.
  - **Terraform:**
    - `terraform_init` was ok: the providers installed against the read-only lock file, and the databricks provider took
      `DATABRICKS_AUTH_TYPE=pat`;
    - `terraform_plan` showed `changes: false` (`-detailed-exitcode` 0), summary "No changes. Your infrastructure matches the
      configuration.";
    - `terraform_summary` was `{"plan": {}, "destructive": []}`: no resource change of any kind, recorded in full.
  - **The bundles:** core and admin 0/0/0 before Terraform, and telemetry 0/0/0 after it. Evals showed 3 updates, no delete or
    recreate. A cap-ci plan of the same tree shows they are only the three harbor Jobs' `--kit-commit`, `a00089e` → `f05e1c1`.
  - No secret in the output: 0 lines match `dkea`, `dapi…`, `eyJ…`, `Bearer …`, `DATABRICKS_TOKEN=` or `PGPASSWORD=`.
- **Cleanup:** the folder was deleted, and `workspace/get-status` no longer finds it.
- The proof wheel's package members (SHA-256, first 16 characters), which the PR head must reproduce:
  - `fac24a343a614894` `cap_kit_ops/__init__.py`
  - `89ec317cd8f586a3` `cap_kit_ops/build_wheel.py`
  - `9bc87a92240f1e8e` `cap_kit_ops/deploy.py`
  - `afd0588f0c0e4b7d` `cap_kit_ops/tools.json`

## PR-2a-1b: an environment's inputs from a folder (`--config`)
A new environment needs four input files in `config/<env>/`, not one:
- `kit.yaml`;
- `coding-agent-config.json` and `kill-switch.json`, which `modules/bundle-vars` reads, and whose absence it names as a problem;
- `client.json`, which Terraform's `clients.tf` reads. Its absence fails only at Terraform's plan.

A release carries only `config/dev/`. So `--kit-yaml` gave way to `--config <folder>`: the folder the bootstrap writes for the
environment, `/Volumes/<catalog>/cap_ops/releases/config/<env>/` (PR-4a-3).

**The rules** (`environment_inputs`):
- **With `--config`:** the folder must hold the four files, each a regular file, and nothing else but the bootstrap's
  `identities.json`, which isn't copied. They're copied into `config/<env>/` after the release check and before any command.
  - A missing file, any other file or folder, or a symlink: refused, naming it.
  - A release that already carries `config/<env>/` (dev's): refused, since a release's own inputs aren't replaced.
- **Without `--config`:** the release must carry `config/<env>/`. A run for an environment it doesn't carry is refused, so it can't
  plan with nothing, or with dev's.

**The old path is pinned.** `ops/tests/fixtures/old-path.json` was written from the merged PR-2a-2 code before the change: every
command's argv (the work folder and commit normalised), its working folder, environment keys and stdin, for a dev run of all five
stages, plus the `config/dev` files the module sees.
- The test runs the new code the same way, and compares.
- Three probes made it fail:
  - changing one Terraform flag (`-lock-timeout`);
  - running each bundle's plan before its validate;
  - swapping two flags within the plan's argv.
- The restored code passes.

**No dev run:** dev deploys through `bundles.yml`, not cap-deploy, so a dev run would prove a path nothing depends on (coach). The
first real use of `--config` is PR-4a-3's plan as cap-ci on the scratch workspace.

**Not bound to a hash, by decision:**
- The inputs are the environment's own values, written by the admin through the bootstrap, in a volume that cap-ci's catalog MANAGE
  could also change.
- cap-ci deploys them anyway, and it's a workspace admin, so a hash check here would guard against nobody new.
- The binding that matters is PR-2b's: the digest of the inputs an admin approved, carried in the approval.
- The bootstrap's `identities.json` is allowed in the folder unchecked, and it's never copied or read.
- A folder or file that can't be read is a named refusal.

**Not here:** the two stale descriptions the review found move to PR-4a-3 (coach), so this PR changes code only and deploys
nothing: `variables.tf`'s mention of `policies/*/<environment>/`, and `bundles/admin/databricks.yml`'s `environment`.

### Tests (`ops/tests/test_deploy.py`, 36 in all; 10 new, 1 replaced)
- the old path's golden;
- `--config` puts the four files in place, byte for byte, without `identities.json`, and the module is read for that environment;
- six refusals: a missing file, two missing, an extra file, an extra folder, a symlink, and a release that carries the environment;
- an environment the release doesn't carry, without `--config`;
- a `--config` that isn't a folder, and one whose file can't be read.

## PR-2a-3a: bootstrap mode for core
`--mode bootstrap --stages core` deploys core from the release: the first real deploy cap-deploy makes. Design rev 2
(`~/.cap-dev/tmp/m17/pr2a3a-design.md`), reviewed by the verifier against the CLI v1.26.0 source and by the coach.

**Plan mode reads JSON now** (its own commit, `a592e91`). Both modes run `bundle plan -o json` and read only its `plan`: counts per
action, and every change but `skip` as `<action> <key>`, never a value (a plan holds the resources' remote state).
- The text plan hides a state-only delete (`gone` or `state_only`), so plan mode could have reported ok on a plan the bootstrap refuses.
- An action the CLI doesn't name (`bundle/deployplan/action.go:46-53`), an empty one included, stops the run.
- A first plan has no `lineage` or `serial` (both omitempty), and `plan: {}` is valid.
- `ops/tests/fixtures/old-path.json` changes by exactly `-o json` on its four `bundle plan` calls; nothing else in the old path moved.

**Bootstrap, per stage** (`bundle_stage`; source citations are to the CLI at v1.26.0):
1. `bundle validate --strict`.
2. `bundle plan -o json`. **The plan may only create** (or leave a resource alone). Anything else is refused before the deploy, naming
   each key and action:
   - a delete or recreate of any type, a state-only one included. For jobs, apps, SQL warehouses, experiments, model services and
     alerts this is the only guard: the CLI's approval check covers schemas, volumes, pipelines, dashboards, Postgres objects, Genie
     spaces and a few more (`bundle/phases/deploy.go:31-78`);
   - an update, `update_id` or resize: the workspace differs from the release, which a bootstrap doesn't settle.
3. With nothing to create, nothing is deployed and nothing re-planned.
4. Otherwise **that saved plan is deployed**, `bundle deploy --plan <file>`, without `--auto-approve`. The file is the plan
   command's stdout as it was read, written as UTF-8: the CLI's loader (`deployplan.LoadPlanFromFile`, `bundle/deployplan/plan.go:95-119`,
   the version check at 108-111) decodes one JSON value with unknown fields refused and requires `plan_version` 2, which `plan -o json`
   writes (the same struct, `json.MarshalIndent` then `Fprintln`, `cmd/bundle/plan.go`). The trailing newline is past the value, by Go's
   decoder's documented behaviour, not tried. A non-JSON line on stdout would fail the reader, or the loader, before any change. The
   first real run confirms it.
   - the CLI refuses a plan the state has moved past, by its features, lineage or serial (`bundle/direct/bundle_plan.go:46-69`);
   - unable to prompt (stdin isn't a terminal), it refuses any destructive action in its tracked groups;
   - `deploy --plan` skips the build and the pre-deploy checks (`cmd/bundle/utils/process.go:277-283`), and uploads files from the
     release folder, which nothing changes during a run.
5. **The re-plan must be all `skip`;** anything else fails the stage, listing each key and action.
- **What the CLI doesn't guarantee (gap 79):** it checks the saved plan when it loads it (`cmd/bundle/utils/process.go:486-502`,
  `bundle/direct/bundle_plan.go:46-69`), before it takes the deployment lock (`bundle/phases/deploy.go:164`), and nothing re-checks under
  the lock. A deploy finishing inside that gap would be overwritten
  unseen. So one bootstrap runs at a time (one-time admin submits now; 2a-3c's Job has one run at a time), and cap-deploy never passes
  `--force-lock`. A lock it can't take fails the deploy; whether the CLI waits or retries first isn't checked.
- **Any other stage in bootstrap mode is refused up front:** admin's bootstrap (its deploy and `bundle run cap_admin`, which needs
  Terraform's grants) is 2a-3a-2, the terraform stage's is 2a-3b, and telemetry and evals read objects that stage creates.
- **What "only creates" promises, and what it doesn't:** it's read against the bundle's state, not the workspace. An object that
  already exists outside the state isn't seen. Schemas, volumes and model services are Unity Catalog objects, unique by name, so a create
  of one that exists fails. For experiments (unique by path, by assumption), the Lakebase project (its `project_id`, by assumption) and
  SQL warehouses (names aren't unique, by assumption: a second `cap-evals` would sit beside a hand-made one), this isn't checked here. So
  the proof's read-only listing before run 1 looks for every type that could collide: no `cap-evals` warehouse, no Lakebase project, no
  `cap_*` schema besides the bootstrap's two (so no volume or model service under one), no `cap-` experiment, and no bundle root under
  cap-ci's home (2026-11-23, `~/.cap-dev/tmp/m17/core-proof/pre-check.txt`; 4a-4's pre-flight on the same workspace found the same).
- **What a failed command prints:** its last 30 lines of CLI text, scrubbed of the token. A deploy's error text can name resource values,
  as the CLI's own output does; the plan itself is never printed.
- **No one-shot rule yet:** that needs Terraform's state ("installed"), so it's 2a-3c's. Until then bootstrap mode runs only by a
  one-time submit as cap-ci, which needs `servicePrincipal.user` on cap-ci, the admin's alone. No standing Job exists.

**What the proof creates, and what it costs while it stays** (core's resources, `bundles/core/resources/`), 20 creates expected, as 4a-3's
plan counted:
- 16 resources: the 7 `cap_*` schemas, the volumes `harbor_runs` and `evals_code`, the experiments `cap-coding-agents` and `cap-evals`,
  the kit's 3 model services (billed only when called), the `cap-evals` warehouse (2X-Small serverless PRO, `auto_stop_mins: 5`: it may
  start when created and stops itself) and the `cap-tfstate` Lakebase project (0.5 to 1 CU, suspended after 300 s idle);
- 4 children, by hypothesis from the files (the plan names them as `<resource key>.permissions` or `.grants`, `bundle/deployplan/action.go`'s
  comment): the permissions of both experiments and of the warehouse, and the grants on `evals_code`. Run 1's keys settle it, and the
  cleanup list is those 20 keys plus the bundle root.
- They stay for PR-2a-3a-2 and 2a-3b, until the cleanup after 2a-3c, which has its own go.
- **`cap-tfstate` has `lifecycle.prevent_destroy: true`.** A deploy that would delete it is refused (`checkForPreventDestroy`,
  `bundle/phases/deploy.go:55-58`). The destroy path wasn't read: the cleanup checks what `bundle destroy` does with it, and deletes it
  separately if needed, once Terraform's state in it is no longer needed.

**The proof's rules, set with the coach before the run:**
- the read-only listing before run 1 must show none of the objects above; if any exists, the proof doesn't start;
- run 1's stop is the whole proof's stop: run 2 runs only if run 1 passed, and anything run 1 created goes on the removal list first.

**The token check is the proof's, not cap-deploy's:** the proof script (`~/.cap-dev/tmp/m17/core-proof/proof.sh output`, scratch, not kit
code) searches the Job's logs and its run output's JSON for `eyJ` followed by 20 or more token characters (a JWT), and for `dkea`,
`dapi` and `dose` followed by hex. cap-deploy itself scrubs the token from what it prints. The saved plan is in the work folder, which
cap-deploy removes in `finally`; the task's disk can't be read afterwards, so that isn't checked.

### Tests (`ops/tests/test_deploy.py`, 61 in all, 25 more than before; the text-plan test replaced by the reader's)
- **The reader:** counts and changes by key, state-only deletes marked, a first plan; six replies refused (not JSON, not an object,
  no plan, and an empty, missing or unknown action).
- **Bootstrap:**
  - validate, plan, `deploy --plan` with that same saved plan byte for byte, then the re-plan; one environment for all four commands,
    a token per command, no `--auto-approve` or `--force-lock` in any argv; the work folder, saved plan included, removed;
  - nothing to create: no deploy and no re-plan;
  - 11 refusals before any deploy, one per kit type for delete or recreate (jobs, apps, warehouses, experiments, model services,
    alerts), state-only deletes of a schema and a volume, and an update, an `update_id` and a resize;
  - a re-plan that isn't all `skip` fails the stage, naming the change;
  - a failed deploy (no re-plan after it) and a failed re-plan stop the run, with no token printed and no saved plan left;
  - no plan value is ever printed, in plan mode or in a refusal;
  - bootstrap of all stages, or of core and admin, refused up front; `--mode apply` refused.
- **Mutation probes**, each caught: deploying a fresh plan instead of the saved one; `--auto-approve`; updates allowed; no re-plan;
  the re-plan's changes ignored; deploying with nothing to create; bootstrap of any stage; an unknown action accepted; a state-only
  delete let through.

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as cap-ci; under Austin's approval of PR proofs there; PR #181)
The release of head `2db7e39` (anchor `0233fec8…`, 708 files). The bootstrap's prepare (run `590493496284115`, as Austin) stored it and
cap-deploy's wheel in `releases/0233fec8…/` (the two store rows DONE). Every identity, access row and input was ALREADY, and there was
no FIX or STOP. Then two
one-time submits as cap-ci (`run_as`, serverless environment 4), each `--mode bootstrap --stages core --config …/config/prod`.

**Before run 1** (read-only, as Austin, 14:59Z; `pre-check.txt`): only the Starter warehouse, stopped; no Lakebase project; schemas
`cap_ops`, `cap_secrets`, `information_schema`; cap-ci's home holds only the platform's own `.db_internal` and `.conversations`; no `cap-`
experiment. So none of core's objects existed, and the proof could start.

**Run 1** (run `722194593393626`): SUCCESS, every pass rule met.
- identity cap-ci; the release checked (708 files, commit `2db7e39`); the four inputs from the folder; CLI 1.26.0 and Terraform 1.17.1
  checked against `tools.json`; target `kit`, no problems; core validated.
- **The plan: exactly 20 `create`, nothing else,** by key (the four children as the files predicted):
  - `resources.schemas.`: `cap_gateway`, `cap_obs`, `cap_traces`, `cap_skills_beta`, `cap_skills_stable`, `cap_evals_schema`,
    `cap_images`;
  - `resources.volumes.harbor_runs`, `resources.volumes.evals_code` and `resources.volumes.evals_code.grants`;
  - `resources.experiments.cap_coding_agents` and `resources.experiments.cap_evals`, each with `.permissions`;
  - `resources.model_services.`: `coding_default`, `coding_fast`, `coding_codex`;
  - `resources.sql_warehouses.cap_evals_warehouse` and its `.permissions`;
  - `resources.postgres_projects.cap_tfstate_project`.
- **The deploy of that saved plan succeeded,** so the CLI's loader took the file as cap-deploy wrote it (newline included).
- **The re-plan: exactly 20 `skip`.** Done ok.
- 0 token-like strings in the Job's logs and output.

**Run 2, the same release and inputs** (run `206768239712927`): SUCCESS. The plan was exactly 20 `skip`, so "nothing to create": no
deploy and no re-plan ran. Done ok, 0 token-like strings.

**What core made** (read-only listings afterwards, `after-list.txt` and `after-owners.txt`): the 7 schemas, each owned by cap-ci (the
saved check compares each owner with cap-ci's application ID: all `true`); `cap_evals.harbor_runs` and
`cap_evals.evals_code`; the experiments `/Users/<cap-ci>/cap-coding-agents` and `/Users/<cap-ci>/cap-evals`; the model services
`cap_gateway.coding_default`, `coding_fast` and `coding_codex`; the `cap-evals` warehouse, created by cap-ci (RUNNING after create, as the
cost note expected, `auto_stop_mins: 5`); `projects/cap-tfstate`; and the bundle root `/Users/<cap-ci>/.bundle/cap-core`.

**The removal list, for the cleanup after 2a-3c (its own go):** the 20 keys above, as a core `bundle destroy` as cap-ci (`cap-tfstate`
separately if `prevent_destroy` holds it), then the bundle root.

**Afterwards:** the release copies (`releases/0233fec8…/`), the uploaded zip and the imported notebook were removed. The removals don't
stop on a failure (`|| true`), so the listings are the check (`after-tidy.txt`, `after-owners.txt`): the volume holds only `config`,
`config/prod/` the four inputs and `identities.json`, and the notebook folder doesn't exist. Core's objects stay for 2a-3a-2 and
2a-3b.

## PR-2a-3a-2: admin's bootstrap
`--mode bootstrap` now runs `--stages core,admin` as well as `--stages core`, in deploy order. Any other set is still refused up front:
terraform arrives with 2a-3b, and telemetry and evals read objects it creates. Design rev 3 (`~/.cap-dev/tmp/m17/pr2a3a2-design.md`),
reviewed by the coach and, against the CLI v1.26.0 source, by the verifier.
- **admin's stage is core's:** the plan may only create, that saved plan is deployed, and the re-plan must be all `skip`.
- **What a first deploy does to the app** (`bundles/admin/resources/app.yml`: `cap-admin`, `lifecycle.started: true`): it creates the
  app with its compute (`NoCompute = !started`, `bundle/direct/dresources/app.go:125-133`), then `WaitAfterCreate` runs `manageLifecycle`,
  which deploys the code and waits for the deployment (`app.go:221-250, 345-355`; `bundle/appdeploy/app.go:82`).
  So no `bundle run cap_admin` is needed for it. That run ships later code-only changes, and bundles.yml's order doesn't change.
- **The app is read back after the stage** (`app_ready`), even with nothing to create. The CLI saves the app's state before the code
  deploy (`bundle/direct/apply.go:93-108`), so a first deploy whose code failed leaves an app in state with no deployment, and every later
  plan is all `skip`. The run fails unless `apps get cap-admin` shows compute ACTIVE and an active deployment SUCCEEDED from the bundle's
  own synced source, `<kit_folder>/.bundle/cap-admin/<env>/files/app`. Only bootstrap mode reads it.
- **A stopped app** plans an update against `started: true`, which the create-only rule refuses, and the read-back fails as well.
- **The re-plan is the round trip's first test:** after the deploy it compares `config.command`, `source_code_path` and `git_source`
  with what the deploy sent (`config.env` values aren't compared from CLI 1.24.0 on, `docs/evidence/m11-command-center.md`). A mismatch
  fails the stage, and the fix would be in `bundles/admin`.
- **The recovery, one path for every failure:** if the read-back fails or the re-plan isn't all `skip`, the app is deleted (under its own
  go, recorded), and the bootstrap runs again. A bundle resource that's gone remotely plans as a `create`
  (`bundle/direct/bundle_plan.go:372-376`), which the bootstrap allows. The failure message names this. Nothing is fixed in place.
- **Cost:** the app runs from its deploy until it's removed. `app.yml` sets no `compute_size`, so it's the default Medium: 0.5 DBU an
  hour, about 12 DBU a day (Databricks Apps compute sizes, docs.databricks.com). It isn't stopped in between: a stopped app is an
  update the bootstrap refuses. 2a-3b's proof follows straight after. `system.billing.usage` lags by hours, so its actual usage is read
  after that proof, filtered to this workspace and the app.
- **What the app is given:** its env is the catalog, the kit folder, the warehouse ID, the environment, cap-probe's application ID and
  AppKit's telemetry switch (`app.yml`), so its build and run logs have no secret to show. The proof's token check covers cap-deploy's
  Job output, not the app's own logs.
- 2a-3b depends on this: Terraform's `data "databricks_app" "admin"` (`command_center.tf:7-13`) needs the app.

### Tests (`ops/tests/test_deploy.py`, 74 in all, 13 more)
- `core,admin` in either order on the command line runs core, then admin (validate, plan, deploy, re-plan), each with its own bundle's
  values;
- a non-create in admin (the stopped-app update among them) stops before admin's deploy, after core deployed;
- the read-back: one `apps get cap-admin` with the token and no bundle values. The run fails, with nothing deployed, when the app has
  no deployment, is stopped, has a failed deployment, runs someone else's source, or doesn't exist;
- plan mode never reads the app;
- the app's name, its `source_code_path` and the bundle's root path are `bundles/admin`'s (a drift test);
- refused up front: admin alone, core and terraform, and all stages.
- **Mutation probes**, each caught: no read-back; the source not checked; the read-back in plan mode too.

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as cap-ci; under Austin's approval of PR proofs there; PR #182)
The release of head `9edb843` (anchor `bdc6abe1…`, 716 files), stored by the bootstrap's prepare (run `24798120253638`, as Austin): the two
store rows DONE, every identity, access row and input ALREADY. Raw outputs: `~/.cap-dev/tmp/m17/admin-proof/`.
- **Pre-flight check 3 now shows FIX** (`["cap_evals", "cap_gateway", "cap_images", "cap_obs", "cap_skills_beta", "cap_skills_stable",
  "cap_traces"]`, 7): core's own schemas, which #181's proof showed are owned by cap-ci (`~/.cap-dev/tmp/m17/core-proof/after-owners.txt`);
  their owners weren't read again here. That's the re-run case PR-4a-4 left open ("a re-run after
  cap-deploy's first deploy will count the kit's own schemas"). The row doesn't block. Settling it is a follow-up for the bootstrap,
  before PR-4b.

**Before** (read-only, 15:20Z, `pre-check.txt`): no app `cap-admin`, no apps at all, and only core's bundle root under cap-ci's home.

**Step 0, a plan-mode run of `core,admin`** (run `996730767845327`): SUCCESS. core planned 20 `skip`. admin's plan, by key: **exactly 2
`create`**, `resources.apps.cap_admin` and `resources.apps.cap_admin.permissions`. Those were run 1's pass rule. It's also plan mode's
first reading of real `bundle plan -o json` output. The admin bundle root exists afterwards (`after-list.txt`); it's the first
command that could have made it, since `bundle validate` creates a bundle's root. It's on the removal list.

**Run 1, the bootstrap of `core,admin`** (run `277468578035285`): SUCCESS, every rule met.
- core: 20 `skip`, nothing to create, no deploy;
- admin: exactly the 2 creates from step 0; the deploy of that saved plan ok; the **re-plan 2 `skip`** (the deploy's command and source
  round-trip);
- **the read-back ok:** compute ACTIVE, deployment SUCCEEDED, source the bundle's own;
- done ok; 0 token-like strings.

**Run 2, identical** (run `785350414890327`): SUCCESS. Both stages planned all `skip` and deployed nothing; the read-back ok; done ok; 0
token-like strings.

**The app afterwards** (read-only, 15:33Z, `after-list.txt`): `cap-admin`, created by cap-ci, compute ACTIVE, app RUNNING, its active
deployment SUCCEEDED from `…/.bundle/cap-admin/prod/files/app`, compute size MEDIUM (0.5 DBU an hour). Its permissions: CAN_USE for the
admin, CAN_MANAGE for its creator and for `admins`. cap-ci's bundle roots are `cap-core` and `cap-admin`.

**The removal list gains** `resources.apps.cap_admin` and its `.permissions`, and the bundle root `/Users/<cap-ci>/.bundle/cap-admin`.
The app runs until then, through 2a-3b's proof.

**Afterwards:** the release copies, the uploaded zip and the imported notebook were removed. The listing (`after-tidy.txt`) shows the
volume holding only `config`, and `config/prod/` holding the four inputs and `identities.json`.

## PR-2a-3b: the terraform stage's bootstrap
`--mode bootstrap` now runs `--stages core,admin,terraform` too. Telemetry and evals are PR-2a-3b-2, each with its own proof; 2a-3c
(the one-shot rule and the entry point) comes after both. Design rev 2 (`~/.cap-dev/tmp/m17/pr2a3b-design.md`), reviewed by the coach.
After plan mode's init, `plan -out` and `show -json`, the stage goes on (`terraform_stage`):
- **The plan may only create** (or read a data source, or leave a resource alone). The state is a new environment's
  (`cap_workspace_<env>`), so an update, delete, replace or forget means it isn't: they're refused before the apply, by address. An
  action cap-deploy doesn't know still stops the run.
- **That saved plan is applied:** `terraform apply -input=false -no-color -lock-timeout=120s <tfplan>`. Terraform refuses a saved plan the
  state has moved past. The plan holds no ephemeral value, so the token comes from the environment again (`TF_VAR_ci_token`), with a
  fresh Lakebase credential, as for every command.
- **One creates-only retry** if the apply fails. Clean room 3's first apply created 79 objects, then all six managed tables failed with
  only "cannot create sql table: statement failed to execute: FAILED", and a second apply made them
  (`~/.cap-dev/tmp/cleanroom3-records/clean-room-log.md`, row 19). So: a new `plan -out` and `show -json`, applied only if every change is
  a `create`, or a `replace`, at an address the first plan created (compared by address), else the run stops naming the extras. One
  retry at most.
  - The replace is the case where a provider saved a partial object on the failed create: Terraform taints it, and the next plan replaces
    it (terraform v1.17.1 `node_resource_apply_instance.go:293-338`, `node_res.go:1343-1355`). At an address the first plan created, that's
    this run's own object, so nothing that existed before the run can be deleted. Clean room 3's failures left no state, so its retry
    was all creates.
  - A retry plan with nothing left to create applies nothing.
  - The failed apply's last 30 lines are printed, scrubbed of the token and the credential, since the provider's error is all there is.
- **Then the plan must show no changes** (`plan -detailed-exitcode` exits 0). That holds on every path: with nothing to create,
  nothing is applied, but the final plan still runs.
- **Terraform facts behind it** (the verifier, by v1.17.1 source): `apply <plan>` refuses a plan whose state lineage or serial moved
  (`internal/backend/local/backend_local.go:313-341`; the pg backend gives that metadata); an ephemeral variable set at plan time must be
  set again at apply (`backend_apply.go:292-333`), from `TF_VAR_*`; the pg backend's lock is a non-blocking advisory lock, retried by the
  CLI's locker up to `-lock-timeout`.
- `show -json` is parsed from stdout alone, never printed: a plan's JSON holds the values it would write.

**What its proof changes beyond the kit's own objects:** the workspace's coding-agent config (none was published, pre-flight check 6),
so the kit's model services, MCP servers, skills, managed settings and kill switch go live for that workspace's coding agents; and
cap-eval's rule set, which becomes Terraform's (the admin's manager rule goes). **Austin's go for the publication, asked separately
in this session (2026-11-23): "Yes, publish it".**

**Printed for each plan** (`terraform_summary`, `retry_summary`): counts per action, the number unchanged, and every change as
`<action> <address>` (addresses only, never values). Run 1's create addresses are the removal list, and run 2's unchanged count is
checked against them.

**The removal list after 2a-3c, in order, each step with its own go** (from the coach's review; nothing here is removed by this PR):
1. **The four eval tables** (`harbor_trials`, `harbor_gate_results`, `harbor_integrity`, `harbor_quality`; `prevent_destroy`): **Austin
   chose to drop them at the cleanup (in this session, 2026-11-23)**: they'll hold only the scratch workspace's proof rows. `terraform state rm` first,
   while the state still exists, then the drop.
2. The other `prevent_destroy` objects: the coding-agent config restored through the API to what it was before (none published), and
   the two command-center objects (`command_center.tf:105, 148`), each `state rm`'d.
3. `terraform destroy` as cap-ci for everything else in state (`ci_runs` and `secret_expiry` among them), while the state exists.
4. The bundles: telemetry and evals (once 3b-2 deploys them), then admin, then core. `cap-tfstate` goes last of all (its own
   `prevent_destroy`).
5. **Objects in no state:** the 12 in `cap_traces` that the experiments' trace destination made (8 tables, 4 views; see "Before").
   No bundle or Terraform destroy names them. They go with the `cap_traces` schema if core's destroy deletes it with its contents (as
   clean room 3's core destroy did with its schemas, R4), or they're dropped by hand first. The cleanup lists `cap_traces` afterwards
   to check.

### Tests (`ops/tests/test_deploy.py`, 88 in all, 14 more)
- the stage's commands in order: init, plan, show, apply of the same saved plan, then `plan -detailed-exitcode` with no `-out`. A
  credential per command; the apply gets the ephemeral token; no secret in any argv;
- the plan's changes printed by address;
- refused before the apply: an update, a delete, a replace and a forget, each named by address and nothing else;
- nothing to create: no apply, but the final plan still runs and must show no changes;
- a failed apply, then a retry of a subset of the first creates, applied from its own saved plan. The provider's error is shown, without
  the credential;
- a retry with a new address, or with an update, is refused; a replace only at an address the first plan created (this run's own
  tainted object) is applied, and a replace elsewhere is refused; a retry with nothing left to create applies nothing;
- a second failed apply fails the run (one retry only), and so does a final plan with changes;
- plan mode's commands unchanged (the old-path golden).
- **Mutation probes**, each caught: updates let through; no retry; the retry not limited to the first creates; no final plan; a fresh
  plan applied instead of the saved one; the terraform stage refused in bootstrap.

### Proof on the PR head (2026-11-23, `harness-deployment-v4`, as cap-ci; under Austin's approval of PR proofs there, and his go for the publication; PR #185)
The release of head `f171d10` (anchor `e7e5aa76…`, 716 files), stored by the bootstrap's prepare (run `234536499816966`, as Austin: the
two store rows DONE, the rest ALREADY but pre-flight 3's two known FIX rows). Raw outputs: `~/.cap-dev/tmp/m17/terraform-proof/`.

**Before** (read-only, 16:11Z, `pre-check.txt`, `ruleset-before.json`): no coding-agent config published; no tables in `cap_obs`,
`cap_evals` or `cap_gateway`, and no volume in `cap_gateway`; cap-eval's rule set manager = [cap-ci, the admin] (PR-4a-5). `cap_traces`
already held 12 objects, none of them a bundle or Terraform resource: 8 `cap_agents_otel_*` / `cap_evals_otel_*` tables and 4
`*_trace_metadata` / `*_trace_unified` views. cap-ci created them at 15:02:11-17Z, during #181's core run 1 (started 15:01:02Z), and the
two experiments carry MLflow's trace-storage tags naming such tables (`mlflow.experiment.databricksTraceSpanStorageTable` and the like).
So they're the experiments' trace destination, made when core created the experiments (`cap-traces-origin.txt`).

**Step 0, plan mode `--stages core,admin,terraform`** (run `271885669470066`): SUCCESS. core 20 `skip`, admin 2 `skip`; Terraform's
plan **100 to add, 0 to change, 0 to destroy**, `show -json` exactly 100 `create` and nothing else, listed by address
(`step0-changes.txt`): 65 `databricks_grant`, 16 `databricks_sql_table` (the six managed tables and the views), 12 `databricks_file`
(the clients volume's files), 3 `databricks_entitlements`, and one each of `restful_resource.coding_agent_config`,
`databricks_volume`, `databricks_group_member` and `databricks_access_control_rule_set.eval`. No data source appeared in
`resource_changes`. 0 token-like strings.

**Run 1, the bootstrap of the three stages** (run `676895362242406`): SUCCESS, every rule met.
- core and admin: nothing to create; the app read back ACTIVE with its deployment SUCCEEDED;
- Terraform's plan: the **same 100 addresses, all `create`**, as step 0 (`run1-changes.txt` equals `step0-changes.txt`);
- **the apply succeeded the first time:** no retry was needed, so clean room 3's six-table failure didn't recur here;
- the final plan: "No changes. Your infrastructure matches the configuration."; done ok; 0 token-like strings.

**Run 2, identical** (run `102133008164466`): SUCCESS. Terraform's plan "No changes", **100 unchanged** (the state holds exactly run 1's
100 creates), nothing applied, and the final plan "No changes". core and admin nothing to create; the app read back ok.

**What it changed, read afterwards** (read-only, as Austin, `after-checks.txt`, `clients-volume.txt`, `ruleset-after.json`):
- **The coding-agent config is published**, one config. `config/prod/coding-agent-config.json` has three keys, `default_agent`,
  `enabled_agents` and `mcp_servers`, and each equals the published one's (compared as JSON with sorted keys, `config-compare.txt`). The
  published object's other fields are the server's: `name`, `spec_version`, the times and user IDs.
- **cap-eval's rule set is Terraform's:** manager = [cap-ci], user = [cap-ci] (`eval_job_deployers` is empty here). The admin's manager rule
  is gone, as quickstart step 1 says, and the admin could still read the set as a workspace admin, so the cleanup's checks work as Austin.
- **The six managed tables**, with their columns as Terraform made them (for -27's PR-J): `cap_evals.harbor_trials`, `harbor_gate_results`,
  `harbor_integrity` and `harbor_quality`; `cap_obs.ci_runs` and `cap_obs.secret_expiry` (`after-checks.txt` lists every column and
  type). The other 10 `databricks_sql_table` addresses are views: 6 in `cap_obs`, `agent_turns` in `cap_traces`, and the rest. The four
  other views in `cap_traces` (`*_trace_metadata`, `*_trace_unified`) predate the apply and aren't Terraform's (see "Before").
- **The clients volume** `cap_gateway.clients` (`clients-volume.txt`): `install.sh`, `config/prod/client.json`, the change manifest under `changes/`, and every
  rendered drop-in: `policies/claude/prod/managed-settings.d/` (`50-cap-gateway.json`, `55-cap-mcp.json`), the standard, strict and
  tracing tiers, `tracing/prod/…/66-cap-mlflow-tracing-prod.json`, and Codex's `managed_config.toml`, `model-catalog.json` and
  `requirements.toml`.

**The removal list gains** the 100 addresses in `run1-changes.txt`, in the order this section's removal list gives.

**Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`, and
`config/prod/` the four inputs and `identities.json`.

## PR-2a-3b-2: telemetry and evals after Terraform
`--mode bootstrap` now takes the stages from core up to any one, with none skipped (`BOOTSTRAP_STAGES` is every prefix of the deploy
order): each stage reads what the ones before it made. telemetry's and evals' stages are core's: create-only, that saved plan
deployed, the re-plan all `skip`. A refused plan now names its first unexpected change before the full list (-27's idea), in every
stage. Design: `~/.cap-dev/tmp/m17/pr2a3b2-design.md`, reviewed by the coach and, against the CLI v1.26.0 source, by the verifier.

**No read-back is needed here** (by source; the app was the exception):
- jobs (`dresources/job.go:154-165`), alerts (`alert.go:40-50`) and Genie spaces (`genie_space.go:127-170`) are one create call each,
  with no post-create step. A failed create saves nothing, and the next plan shows a create.
- A dashboard publishes inside its create call (`dashboard.go`, DoCreate). A failed publish moves the draft to the trash and saves
  nothing. A stale publish later reads as unpublished (`DoRead`: `Published` only when the published revision is at least the
  draft's, `dashboard.go:70-80, 163-176`), so it plans as an update, which the create-only rule refuses. Two caveats, by source:
  unparseable timestamps read as current; and if the trash also fails, the draft is orphaned and the next run makes a second
  dashboard, so that recovery is by hand.
- Permission children (telemetry's Genie space has two) are plan keys of their own: a failed one shows as a create on the next plan.
- A Job's `run_as` cap-eval is checked by the server at create: Terraform's rule set gives cap-ci `servicePrincipal.user` on cap-eval
  (#185), and a missing grant fails the create, closed.

**The evals wheel:** `build_wheel.py` names it `0.1.0+<hash of its contents>` and writes fixed zip times, so one release builds the
same wheel, and the re-plan's rebuild matches. `deploy --plan` uploads what the artifact's glob (`dist/cap_kit_evals-*.whl`) matches at
deploy time (`bundle/libraries/remote_path.go:25-110`), not a path the plan fixes. That's the plan's wheel only because each run's work
folder is new and holds the one build the plan made: an inference from cap-deploy's workflow, not a CLI guarantee. The evals proof
records the deployed wheel's name and RECORD SHA-256.

**What runs on a schedule once it's deployed** (the scratch environment's values): the canary and the on-change trigger stay PAUSED
(`canary_pause_status` and `change_eval_pause_status` default to PAUSED, and the scratch kit.yaml doesn't set them), and so do telemetry's
alerts (`alert_pause_status`). **Four eval alerts are UNPAUSED in the bundle** (`eval_regression`, `eval_infra_errors`,
`session_credentials`, `session_loops`; `bundles/evals/resources/alerts.yml`, not a variable). Each runs once a day at 11:00 UTC on the
`cap-evals` warehouse until the cleanup, and mails `alert_email`, which is Austin on the scratch environment.

**No eval run is started** by this PR: an oracle run there (no tokens, print-only, no table rows) would be its own step, with its own go.

### Tests (`ops/tests/test_deploy.py`, 90 in all, 2 more)
- the default (every stage) bootstraps core, admin, terraform, telemetry and evals in that order, deploying only what has creates;
- a refusal names its first unexpected change before the full list;
- refused up front: admin alone, core and terraform, and every stage but terraform (a gap);
- **mutation probes**, each caught: bootstrap stopping before evals; a stage list with a gap allowed.

### Proofs on the PR head (2026-11-23, `harness-deployment-v4`, as cap-ci; under Austin's approval of PR proofs there; PR #186)
The release of head `a7854c1` (anchor `380bce56…`, 716 files), stored by the bootstrap's prepare (run `128884845982457`, as Austin: the
two store rows DONE, the rest ALREADY but pre-flight 3's two known FIX rows). Raw outputs: `~/.cap-dev/tmp/m17/te-proof/`.

**telemetry**
- **Step 0**, plan mode through telemetry (run `644578123768851`): core 20, admin 2 and Terraform's 100 unchanged; telemetry **exactly 8
  `create`** (`t-step0-changes.txt`): the five alerts `gateway_success_fast_burn`, `gateway_success_slow_burn`, `gateway_ttfb`,
  `usage_freshness` and `usage_runaway`, the dashboard `t0`, and the Genie space `gateway_debug` with its `.permissions`.
- **Run 1**, the bootstrap through telemetry (run `42583461333421`): the same 8 creates, the deploy ok, the **re-plan 8 `skip`** (the
  dashboard's publish round-trips), done ok, 0 token-like strings.
- **Run 2**, identical (run `5488664429387`): telemetry 8 `skip`, nothing deployed, done ok.
- Afterwards (read-only, `t-after.txt`): the five alerts PAUSED, the dashboard "Coding-agent gateway (T0)" ACTIVE, the Genie space
  "[cap] Gateway: debug a session".

**evals**
- **Step 0**, plan mode through evals (run `367581859589253`): every earlier stage unchanged; evals **exactly 24 `create`**
  (`e-step0-changes.txt`): the six Jobs `cap_harbor_regression`, `cap_harbor_codex`, `cap_harbor_terminus`, `cap_record_trials`,
  `cap_session_review` and `cap_evals_on_change`, the dashboard `evals`, and the five alerts `eval_regression`, `eval_infra_errors`,
  `eval_canary_missing`, `session_credentials` and `session_loops`, each with its `.permissions`.
- **Before run 1, one input change, made by Austin** (session -27 caught it): `cap-session-review` runs daily at 06:00 UTC by default
  (`session_review_pause_status`), so `bundles.evals.session_review_pause_status: "PAUSED"` was added to the scratch environment's
  `kit.yaml`. The auto-mode classifier refused my overwrite of that file, so Austin ran `pause-session-review.sh` himself (a diff of
  one line, read back). It doesn't change any plan key, only the Job's schedule state, so step 0's keys stand. One consequence: the
  stored `kit.yaml` now differs from what the bootstrap rendered, so the next `prepare` shows it KEPT, not ALREADY (PR-4a-3's rule for
  an edited input), and keeps the pause.
- **Run 1**, the bootstrap of every stage (run `747939887100726`): the same 24 creates, the deploy ok, the **re-plan 24 `skip`**, done
  ok, 0 token-like strings. The re-plan rebuilds the wheel, so this is also where a nondeterministic wheel would have shown.
- **Run 2**, identical (run `543246526403802`): evals 24 `skip`, nothing deployed, done ok.
- **Afterwards** (read-only, `e-after.txt`):
  - `run_as` cap-eval for the five eval Jobs. `cap-evals-on-change` runs as cap-ci (`on_change.yml:21-22`), by design: it only starts
    the eval Jobs.
  - **Nothing scheduled runs an eval:** the canary (`cap-harbor-regression`'s schedule) PAUSED, `cap-session-review`'s schedule PAUSED,
    and the on-change trigger PAUSED.
  - The alerts (`alerts-check.txt`, all ten kit alerts read again at 18:00Z, because `e-after.txt`'s listing missed
    `session_credentials`): `eval_canary_missing` PAUSED (it follows the canary); `eval_regression`, `eval_infra_errors`,
    `session_credentials` and `session_loops` UNPAUSED (hard-coded). All five run at `0 0 11 * * ?` UTC on the `cap-evals` warehouse,
    and each one's only recipient is kit.yaml's `alert_email`, which is the admin who ran the bootstrap (compared, not printed).
    Telemetry's five are PAUSED.
  - **The wheel:** the Jobs reference `cap_kit_evals-0.1.0+9a60f2157f61-py3-none-any.whl`. The admin has no READ VOLUME on
    `cap_evals.evals_code` (`evals-code-ls.txt`), so the deployed file's bytes weren't read. Instead the wheel was rebuilt locally
    from the same release zip with its own `build_wheel.py`: the rebuild has the same name, and its RECORD SHA-256 is
    `78fc4296c36de0ea…`. The name's version is a hash of the wheel's contents, so the deployed wheel being the release's is an
    inference from the name, not a byte comparison.
- **The removal list gains** telemetry's 8 keys and evals' 24 (`t-step0-changes.txt`, `e-step0-changes.txt`), in the order this file's
  removal list gives.
- **Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`,
  and `config/prod/` the four inputs and `identities.json` (its `kit.yaml` now with the session-review pause).

## PR-2a-3c: the one-shot rule
Bootstrap mode only creates, so re-running one release is harmless: it creates what's missing, and on a finished install nothing. A
**new** release is different: create-only would still let its new resources in without apply mode's approvals (PR-2b). So bootstrap
mode now keeps one install record per kit folder, `<kit_folder>/.cap-deploy/install.json`, and only the release it names may continue
the install. Design: `~/.cap-dev/tmp/m17/pr2a3c-design.md` rev 3, reviewed three times by the coach.

**The rule** (`install_record`, `finish_record`; bootstrap mode only, after the values are read and before any stage):
- **No record:** a first install. This run writes one (`environment`, `release`, `commit`, `status: started`, `started_at`,
  `finished_at: null`), without overwrite, reads it back, then runs the stages.
- **The same release,** `started` or `finished`: it goes on, a resume or a re-run, and the record isn't written.
- **Another release** of either status: refused before any stage. The message names the record's release, commit, status and date, and
  how to re-open the bootstrap on purpose: a workspace admin deletes the record.
- **Another environment's record:** refused. One kit folder holds one bootstrapped environment.
- **A record that can't be read** (any error but NotFound, shown by class only), isn't JSON, lacks a field, has an extra one or an
  unknown status: refused, naming the file.
- **Finishing:** only a run of every stage that succeeded marks it `finished`. It re-reads the record first and refuses if it no longer
  names this release, and a finished record is left as it is. A failure or a refusal leaves `started`, so only the same release, or an
  admin's delete, continues.
- **Races:** two first runs both write without overwrite, and the second gets `ResourceAlreadyExists` and is refused. The finishing
  re-read and write are two calls, so a second run could finish in between. The release check makes that harmless, since both runs
  would be the same release.

**What it guards against, and what it doesn't:** a person or a bad run bootstrapping a new release by mistake. It doesn't guard
against cap-ci, which writes its own kit folder, or against workspace admins, who can delete the record. Two environments sharing one
catalog aren't something the bootstrap supports, and nothing here checks for it. The errors name the record's path, and so the kit
folder; other kit errors already name it.

**Installs made before this PR have no record** (the scratch workspace is the only one). The rule can't tell them from a first install,
so their first bootstrap after this PR writes `started` with whatever release it runs, even though another release installed it. There,
the record names the wrong release, and that first run's creates in the stages before evals go in under no rule. Evals' create-only
refusal still stops it, because a new release updates the harbor Jobs' `--kit-commit`. Accepted for the scratch workspace only. Every
install from this PR on starts with a record.

**The API, checked on the scratch workspace first** (`~/.cap-dev/tmp/m17/oneshot-proof/apicheck/`, as the admin in their own home, a
throwaway folder deleted afterwards and checked):
- `mkdirs` makes the folder and is idempotent.
- `import_` with format RAW makes a FILE at the exact path, `.json` kept and `/Workspace/` prefix accepted. `export` with format AUTO
  returns the same bytes.
- A second import without overwrite raises `ResourceAlreadyExists`, and with overwrite it replaces the file.
- A missing file raises `ResourceDoesNotExist`, which is a `NotFound`.

### Tests (`ops/tests/test_deploy.py`, 118 in all, 28 more)
- **A first bootstrap** writes `started` after the values' `terraform console` and before any stage's first command, then `finished`
  after the last command. The formats are AUTO and RAW, and the folder is made.
- **The same release** goes on: a `started` record is finished, keeping its `started_at`, and a `finished` record is left
  byte-identical.
- **A resume** through telemetry writes nothing, and the record stays byte-identical. A first bootstrap of core alone leaves `started`.
- **Another release** (started or finished) and **another environment** are refused with no stage command run and nothing written.
- **A refused plan and a failed stage** both leave `started`, and the same release then finishes it.
- **Unreadable, not base64, not JSON, not UTF-8, a list, a missing field, an extra field, an unknown status, a lost first-write race, a
  refused write, a refused `mkdirs` and a write that reads back as something else** are all refused before any stage, and the SDK
  error's text is never shown.
- **A record replaced by another release during the run** fails it, and the other release's record is kept. **A record deleted during
  the run** fails it, and it isn't written again.
- **Plan mode** never touches the Workspace API. **A kit folder** that's missing, empty or relative is refused.
- **Every `client.<service>.<method>` in deploy.py** exists in the pinned SDK, by name.
- **Mutation probes** (`~/.cap-dev/tmp/m17/oneshot-proof/mutate.py`, over the whole file, `mutants.txt`), each caught:
  - any record refused, including the same release's: 4 tests fail;
  - the record written only at the end: 10 tests fail;
  - a prefix of the stages finishing the record: 2 tests fail.

**Not covered on a real workspace by this PR's proof:** the `finished` write. The scratch workspace was installed by `a7854c1`'s
release, and any other release plans updates there, because `bundles.evals.kit_commit` is in three harbor Jobs' parameters
(`bundles/evals/resources/jobs.yml:214, 483, 640`). So no run of every stage of this PR's release can succeed there, and only the unit
tests cover `finished` until a fresh install: PR-4b's proof after the scratch workspace's cleanup, and clean room 4a.

### Proof (harness-deployment-v4, as cap-ci; under Austin's approval of PR proofs there; PR #187)
Release A is head `c53b190` (anchor `03401a84…`, 716 files), stored by the bootstrap's prepare (run `225294479839956`, as Austin):
the two store rows were DONE, `kit.yaml` was KEPT (the session-review pause, as #186's record predicted), and pre-flight 3 showed its
two known FIX rows. Before run 1 there was no record (`record-before.json`: "doesn't exist"). Release B is A plus this evidence-only
commit. Raw outputs: `~/.cap-dev/tmp/m17/oneshot-proof/`.
- **Run 1**, A, every stage (run `548062377431581`, FAILED: the refusal):
  - the record was written (`install_record`: started, written), the first write in cap-ci's `.cap-deploy` folder;
  - core 20 skip, admin 2 skip, Terraform 100 unchanged with no changes on the final plan, telemetry 8 skip;
  - **evals was refused**: 21 skip and 3 `update` (`cap_harbor_codex`, `cap_harbor_regression`, `cap_harbor_terminus`); the refusal
    named the first. The run prints keys only; that the change is the `--kit-commit` parameter comes from the bundle (the three Jobs
    are the ones that pass `${var.kit_commit}`) and the release's new commit, not from this output. Nothing deployed; 0 token-like
    strings.
  - The record afterwards (`record-after-1.json`, read as the admin): `environment` prod, `release` A's anchor, `commit` A's,
    `status` started, `started_at` 18:41:09Z (the run ran 18:40:34Z to 18:41:40Z), `finished_at` null.
- **Run 2**, A, `--stages core,admin,terraform,telemetry` (run `951566123229754`, SUCCESS): `install_record` started, not written; every
  stage unchanged; done ok; 0 token-like strings. The record is byte-identical to run 1's (SHA-256 `4f20368c…`).
- **Release B** = `1a1ef0c` (anchor `f31e76b0…`), whose diff from A is only this file; stored by prepare (run `1060260791094334`:
  both store rows DONE, `kit.yaml` KEPT).
- **Run 3**, B, every stage (run `728516272801089`, FAILED: the refusal): **refused by the record** after the values were read. Its steps were `start`,
  `release`, `config`, `tools`, `values`, `refused`, with no stage. The refusal named A's release and commit, `started` and
  18:41:09Z, and ended "To bootstrap another release on purpose, a workspace admin deletes …/.cap-deploy/install.json first". The
  record is byte-identical; 0 token-like strings.
- **The re-open**, as the admin (`out-reopen.txt`): the record read (run 1's bytes), deleted, then "doesn't exist".
- **Run 4**, B, run 2's stages (run `819283993655250`, SUCCESS): no record, so a new one was written (started, written); every stage
  unchanged; done ok; 0 token-like strings. The record afterwards (`record-after-4.json`): `release` B's anchor, `commit` B's,
  `status` started, `started_at` 18:47:38Z (the run ran 18:47:08Z to 18:48:02Z). The folder holds that one FILE (`folder-after-4.txt`).
- **Afterwards:** both releases' copies and the notebook removed in two passes, one per release, checked by listing (`after-tidy.txt`):
  the volume holds only `config`, and `config/prod/` the four inputs and `identities.json`.
- **The scratch workspace now holds the install record** `/Users/<cap-ci>/.cap-deploy/install.json` (B, started). It goes with cap-ci's
  home at the cleanup, or before PR-4b's fresh install there.
- **`finished`** isn't reachable here, as above: PR-4b's proof after the cleanup, and clean room 4a.

## PR-2a-3d: a published coding-agent config is imported, then replaced
**The gap.** The workspace keeps one coding-agent config, created with POST, changed with PATCH, and with no DELETE (the product docs,
"Configure coding agents": "The workspace supports one published configuration"). The quickstart's CLI path imports an existing one
before Terraform's apply (`docs/quickstart.md:555-559`), and pre-flight check 6 says "published: step 4 replaces it". cap-deploy's
bootstrap had no import, so on a workspace with a config already published, Terraform's create of
`restful_resource.coding_agent_config` would fail. That applies to the scratch workspace after its cleanup (remove mode `state rm`s the
config and leaves it published), and to any adopter whose admin published one first.

**Austin, 2026-11-23:** a published config that differs from the kit's is replaced ("Replace it").

**What the bootstrap's Terraform stage now does, after `init` and before the plan:**
- **Read** `GET /api/ai-gateway/v2/coding-agent-configs` as cap-ci. With none published, nothing changes: no `state list`, no import,
  the stage's commands as before.
- **One published:** if `terraform state list` doesn't hold the config's address, import it with the quickstart's ID,
  `{"id": "/api/ai-gateway/v2/coding-agent-configs/<id>", "path": "/api/ai-gateway/v2/coding-agent-configs"}`, using the same token
  and credential as every Terraform command. Only the config's ID is printed: the config names the workspace's models and servers.
- **More than one, or one with no name:** refused, since the API keeps one per workspace.
- **The plan may then hold one `update` besides its creates:** the config's, whichever run imported it, because a run that imported it
  and failed before the apply leaves it in state, and the next must still finish. A `terraform_config` step says it replaces the
  published config. Any other update, delete or replace is still refused, and so is a delete of the config itself. The retry allows
  the same one update. The final plan must still show no changes.
- **Plan mode never imports** (it writes no state) and doesn't read the config.

### Tests (`ops/tests/test_deploy.py`, 129 in all, 11 more)
- **A published config not in state** is imported between init and the plan, with the quickstart's ID, the token and the credential.
  Its ID is printed and its content isn't.
- **The imported config's update goes**, and an update of anything else is refused, named alone.
- **A config already in state** isn't imported again, and its update still goes (`imported_now: false`).
- **An update-only plan** (the config's, no creates) is still applied.
- **The retry** allows the config's update and refuses any other, named alone.
- **No published config:** the stage's commands are as before (init, plan, show, apply, plan).
- **A delete of the config** is refused.
- **Two published, or one with no name:** refused.
- **A failed import** stops the stage before the plan, and the credential isn't printed.
- **Plan mode** neither reads nor imports.
- **Mutation probes** (`~/.cap-dev/tmp/m17/import-proof/mutants.txt`), each caught:
  - the import removed: 5 tests fail;
  - the update exception removed: 2 fail;
  - the exception widened to any update: 1 fails;
  - the retry's exception removed: 1 fails.

### Proof
**No live run here.** On the scratch workspace the config is in Terraform's state (#185 created it), and a bootstrap of a new release
there is refused by #187's record. The first live import is #190's fresh install after the cleanup, which `state rm`s the config and
leaves it published. That proof records the import, then the plan's no-op or update for this address.

## PR-2a-4: remove mode
The scratch workspace's cleanup has to run before #190's fresh install, and every destroy in it runs as cap-ci. cap-ci has no secret
on that workspace (by design), so the destroys run in cap-deploy, a Job as cap-ci. The coach chose this over an admin script (which
would bypass bundle and Terraform state for about 150 objects) and over an untested one-time destroy script. Austin, 2026-11-23: run
it on the scratch workspace with `--discard-history` once the verifier and coach pass it ("Yes, after review"). Design:
`~/.cap-dev/tmp/m17/remove-design.md` rev 2, reviewed twice by the coach and, against CLI v1.26.0's and Terraform 1.17.1's source, by
the verifier.

**Facts it rests on** (CLI v1.26.0 and Terraform v1.17.1 source, saved under `~/.cap-dev/tmp/m17/cli-src/` and `tf1171/`):
- **`bundle destroy`:**
  - it has no saved plan (no `--plan`), and `--auto-approve` skips the prompt (`cmd/bundle/destroy.go:30-35`);
  - it refuses any resource with `prevent_destroy` (`bundle/phases/destroy.go:98`), and deletes the root's files (`:184`);
  - **it deletes a schema with `Force: true`** (`direct/dresources/schema.go:92-98`), so core's destroy drops every table and view in
    the `cap_*` schemas;
  - an app is deleted asynchronously, and DELETING can last about 20 min (`app.go:330-337`);
  - a Lakebase project's delete is soft unless purged (`postgres_project.go:198-203`).
- **`bundle deployment unbind`** removes the key and its children from state only, with no workspace call
  (`direct/bind.go:244-277`).
- **Terraform's `plan -destroy`** checks `prevent_destroy` per state instance (`internal/terraform/node_res.go:208-230`), so a
  `state rm` is enough.

**What `--mode remove --discard-history` does** (every stage; refused on target `dev`; refused without `--discard-history`, since
core's destroy deletes the eval history with its schema):
1. **The stages, in reverse** (`REMOVE_ORDER`): evals, telemetry, Terraform, admin, core. Each goes before what it reads: evals runs as
   cap-eval, whose rule set is Terraform's; telemetry reads Terraform's views; Terraform reads the app and grants on core's objects.
2. **A bundle:**
   - `validate`;
   - for core, `deployment unbind postgres_projects.cap_tfstate_project` first, the one `prevent_destroy` in the bundles;
   - `bundle destroy --auto-approve`, with the CLI's own list of what it deletes printed (keys, never values);
   - then the root `<kit_folder>/.bundle/<name>/<env>` must be gone.
3. **Terraform:**
   - `state rm` of `KEPT_IN_PLACE`'s addresses that the state holds, with their reasons:
     - the seven `prevent_destroy` ones. The coding-agent config stays published, since the API has no DELETE, and the next install
       imports it (#192). The six tables go with core's schemas;
     - three that hold what the bootstrap notebook also makes: cap-ci's `admins` membership and its catalog grant (core's destroy
       needs both), and cap-eval's rule set. The provider deletes a rule set by writing it with no rules
       (`permissions/resource_access_control_rule_set.go` @1.140.0), which would also strip the notebook's rule making cap-ci manager
       of cap-eval;
   - then `plan -destroy`, which may only delete (or read a data source); anything else is refused by address before the apply;
   - that saved plan applied, after which the state holds no resource.
4. **Then:** the Lakebase project `projects/cap-tfstate` deleted with `purge` and read back as NotFound; then the install record
   deleted, which re-opens the bootstrap.

A failure at any step stops the run, with nothing after it run.

**A dry run first** (`--dry-run`, the coach's requirement): every stage lists what it would delete, and nothing is written.
- each bundle's keys in state, from a read-only `bundle plan`, plus the key it would unbind and whether its root exists;
- Terraform's state, split into what it would `state rm` and what it would destroy. A destroy plan can't be made before the `state rm`,
  because `prevent_destroy` refuses it;
- whether the project and the record exist.

**Against silent no-ops** (the verifier's review):
- a destroy that finds no active deployment exits 0 (`destroy.go:289-291`), so it passes only when the bundle's root is gone too, as on a
  re-run;
- a destroy that prints no summary line fails the stage;
- core's project is unbound only when the state still holds it.
- **Accepted limit:** "no active deployment" with the root gone reads as removed, whether it was removed before or someone deleted
  the root by hand while its objects stayed. The state lives under the root, so nothing could destroy those objects anyway, and the
  admin's completion listing names every object, so leftovers show there. `--dry-run` also needs `--discard-history`, which is
  harmless.

**Austin, 2026-11-23, for the scratch run:**
- the coding-agent config stays published until the fresh install replaces it. Until then it names model services core's destroy
  removes;
- the project may be purged;
- cap-ci stays in `admins` with its catalog grant.

**What it doesn't remove** (the admin's, and #190's fresh install needs them):
- the kit SPs, cap-ci's `admins` membership, its catalog grant, cap-eval's secret grants and cap-eval's rule set;
- every `catalog_users` principal's `USE_CATALOG` on the catalog (since `025c4be`): the developers and readers Terraform granted
  keep it after a removal, because a destroy would also revoke a grant they had before the kit;
- the MLflow experiments' runs aren't kept: core's destroy deletes the experiments, and `--discard-history`'s message says so;
- `cap_ops` with the release volume, the identities and the inputs, and `cap_secrets`;
- the cap-deploy Job;
- the published coding-agent config.

**Cost:** billing for the warehouse, the app and the Lakebase compute stops as each is destroyed. The project's storage is freed by
the purge.

### Tests (`ops/tests/test_deploy.py`, 153 in all, 24 more)
- **A full removal:**
  - the stages in reverse;
  - core's unbind before its destroy;
  - Terraform's `state rm` of exactly the kept addresses the state holds;
  - one `plan -destroy` and one apply;
  - the roots checked in order;
  - the project deleted with `purge`;
  - the record gone.
- **Refused before anything runs:** without `--discard-history`, with some stages, `--discard-history` outside remove mode, and
  target `dev`.
- **A destroy plan with an update, create, replace or forget** is refused by address, with no apply and no later stage.
- **These stop the run before the project and the record:** a bundle root left behind, a resource left in Terraform's state (a data
  source left there isn't one), and a project still there after a purged delete. A project already gone is fine, and so is no record.
- **A dry run** deletes nothing (no destroy, unbind, `state rm`, destroy plan, apply, purge or delete) and lists each stage's keys,
  Terraform's split, and the project and record.
- **A bundle with no active deployment** passes only when its root is gone; **a destroy with no summary** fails; **a project already
  unbound** isn't unbound again; **`--env dev`** is refused whatever the target.
- **The SDK calls:** the Lakebase delete returns an operation with `wait()` (not `result()`, which an earlier version called and the
  fakes didn't catch), with `purge`, and `get_project` exists.
- **Kept in step:**
  - `KEPT_IN_PLACE` holds exactly `infra/terraform/workspace`'s `prevent_destroy` resources, parsed from the `.tf` files, plus the
    three for what the notebook also makes, each of which exists there;
  - the unbound key is core's only `prevent_destroy` resource. That test caught my first key (`postgres_projects.tfstate`), which
    isn't the resource's name.
- **Mutation probes** (`~/.cap-dev/tmp/m17/remove-proof/mutants.txt`; each probe restored by `git checkout`), each caught:
  - no `state rm`: 1 test fails;
  - any destroy plan accepted: 4 fail;
  - Terraform last: 6 fail;
  - no purge: 3 fail;
  - `.result()` instead of `.wait()`: 7 fail;
  - no root check: 3 fail;
  - no history gate: 1 fails;
  - no unbind: 1 fails;
  - a no-deployment destroy always passing: 1 fails;
  - no summary check: 1 fails;
  - the rule set not kept: 3 fail;
  - `--env dev` allowed: 1 fails;
  - a dry run that destroys: 1 fails;
  - `catalog_users` not kept, or kept only without its index: probed after the run (`mutants.txt`).

### Proof (harness-deployment-v4, as cap-ci; Austin's go: after review, with `--discard-history`; PR #193)
Release of head `1313bab` (anchor `d97d6a34…`), stored by prepare (run `188687501623310`: no FIX, TODO or STOP). Raw outputs:
`~/.cap-dev/tmp/m17/remove-proof/`. The admin's completion listing was taken before the run (`listing-before.txt`, 39 lines).
- **The dry run** (run `797114565455065`, SUCCESS, 0 token-like strings, nothing written; `dryrun-summary.json`):
  - would delete: evals 24 keys, telemetry 8, admin 2 and core 19, plus core's project, unbound and purged last;
  - Terraform: 10 addresses `state rm`'d and 90 destroyed. That's exactly the 100 #185 created; the only difference is an ID that
    #185's saved list masks;
  - the project and the record exist.
  - These match the removal lists, and Austin read them and said go ("Yes, run the removal").
- **The removal** (run `261444012338775`, SUCCESS, 0 token-like strings; `out-remove.txt`):
  - evals, then telemetry destroyed (telemetry's summary "Destroy: 7 deleted", top-level objects only), each root gone;
  - Terraform: the 10 `state rm`'d with their reasons, the destroy plan 90 deletes, applied, the state empty;
  - admin destroyed (the app) and its root gone;
  - core: `cap_tfstate_project` unbound, then the destroy, its root gone;
  - `projects/cap-tfstate` purged and read back as gone; the install record deleted.
- **The completion listing after** (`listing-after.txt`, diffed against before):
  - **gone:** the seven `cap_*` schemas; `harbor_runs`, `evals_code` and `clients`; both experiments; the `cap-evals` warehouse; the
    app; the six eval Jobs; all ten alerts; both dashboards; the Genie space; the three model services; the project; the record;
    and the four bundle roots;
  - **kept:** `cap_ops` and `cap_secrets`; the release volume and its inputs; the published config (1); cap-ci in `admins`;
    cap-eval's rule set (`servicePrincipal.user` and `.manager`, cap-ci in both); the four SPs; cap-ci's catalog grant
    (`CREATE_SCHEMA`, `MANAGE`, `USE_CATALOG`, `USE_SCHEMA`); the `cap-deploy-prod` Job.
- **Found, and fixed after the run:** Terraform's destroy of `databricks_grant.catalog_users["<admin>"]` revoked the admin's own
  `USE_CATALOG` on the catalog. A `databricks_grant` is authoritative for its principal, so the destroy took a grant the admin had
  before the kit. The first listing stopped there ("User does not have USE CATALOG"). Austin chose to restore it: as the admin (a
  metastore admin there), `USE_CATALOG` only, read back (`admin-catalog-grant-after-restore.txt`), after which the listing completed.
  - The fix, at the head (commit `025c4be`, after this run): `databricks_grant.catalog_users` joins `KEPT_IN_PLACE` for every
    instance (`kept()` matches the indexed addresses), so a removal leaves each principal's `USE_CATALOG` in place.
  - Unit-tested: `test_every_instance_of_a_kept_resource_is_kept_and_nothing_else`, plus the probes below. Its first live run is the
    next removal.
  - **Open for the kit, beyond remove mode:** at create, `catalog_users` takes over a principal's existing grant on the adopter's
    catalog. Whether it also revoked privileges the admin had there beyond `USE_CATALOG` isn't known: #185 saved no grants from
    before. It's recorded in `docs/plan.md` to settle before clean room 4a.
- **Afterwards:** the release copies and the notebook removed, checked by listing (`after-tidy.txt`): the volume holds only `config`.

## PR-2a-5: remove mode clears a partial install, and removes only the install its record names
#197's re-check found a dead end. An install that stopped partway, whose fixed release changes something already made, can't be
continued by reopen, and remove mode couldn't clear it: it stopped on Terraform's missing state. #197's proof also removed release
`8347bd5`'s install with release A, because remove mode took any checked release. Design: `~/.cap-dev/tmp/m17/remove-partial-design.md`
rev 2, with the coach's changes to rev 1.

**What changed:**
- **A Terraform state never written is skipped, on the record's word.** A record cap-deploy writes now carries
  `terraform_apply_started_at`.
  - **How it's set:** null when the install starts. Bootstrap sets it just before its first `terraform apply`, after the create-only
    check, by re-reading the record (it must still name this run's release), writing it and reading it back. It's set once, never
    moved or cleared. A record from before the field gains it at its first apply.
  - **How remove mode reads it:**

    | The record's field | A missing state, or a missing `cap-tfstate` project |
    |---|---|
    | null | skipped (`terraform_never_applied`): Terraform never applied, so nothing has state |
    | a time | a stop, naming the time. If the run stopped before that apply ran, bootstrap the release through Terraform, then remove; if the state was lost after it, the objects have no state to remove them by |
    | absent (a record from before), or no record | a stop, as before |

    A state that exists is used as before, whatever the record says. Without the record's word, Terraform's backend can't tell a state
    never written from one that was deleted.
  - **The project case:** with the field null and no `cap-tfstate` project (core stopped before it made it), nothing asks Lakebase for
    the endpoint.
- **A bundle with no root is skipped before validate** (`no bundle root: never deployed, or removed already`).
  - This applies the CLI's own rule (`assertRootPathExists`, `bundle/phases/destroy.go` @v1.26.0) earlier, because `bundle validate`
    would make the root first. The chain is `validate.Validate`, `FilesToSync`, `files.GetSync`, `sync.New`,
    `EnsureRemotePathIsUsable(dryRun=false)`, then `Workspace.MkdirsByPath(file_path)` (`libs/sync/sync.go:88-90`,
    `libs/sync/path.go:70-75`).
  - Before this, a never-deployed bundle passed only by accident: validate made the root, and destroy deleted it with "Destroy: 0
    deleted". The dry run left `<root>/files` behind.
  - Rev 1 of this design misread that chain. The coach found it, and PR-2a-3a-2's step 0 above had seen it live.
- **The record decides which install is removed.**
  - The record is read before any stage. A record of another environment, or of another release than `--release`, is refused,
    naming both, in the dry run too.
  - No refusal advises deleting the record: "no record goes on", so a delete would be a bypass.
  - A started install moves to the fixed release with reopen first. For a finished one, deleting the record is a deliberate admin
    override, outside the tool.
- **The notebook** accepts and keeps the new field. `cap_deploys_record`, reopen's copy, and the agreement table with `read_record`
  all cover it. A test keeps the field list equal to cap-deploy's `RECORD_OPTIONAL`.
- **A downgrade isn't supported:** an older release's `read_record` refuses a record carrying the field.
- **From the verifier's review:**
  - **The re-read:** the record is read again just before each skip, so a bootstrap that marked it since the removal first read it
    (an apply going) stops the skip. From its re-check, a record that names another release or environment by then (re-pointed
    meanwhile) stops it too, as `mark_terraform_apply` does for bootstrap.
  - **The state project's error:** `project_exists` refuses with the error's class only.
  - **No empty time:** an empty `terraform_apply_started_at` is refused, by cap-deploy and the notebook alike.
  - **Reopen's preview** says, for a record older than the field only, that remove mode stops on a missing state until install's
    first Terraform apply. A re-point keeps the field absent, since nothing shows such an install never applied.
- **Limits:**
  - **Older partial installs:** a partial install started by a release from before this one has no field, so no release removes it.
    The field absent means a stop, and so does a deleted record. Only installs started by this release or later can be cleared this
    way.
  - **A removal re-run after the purge:** if the project was purged but the record's delete failed, and the field holds a time, a
    re-run stops at the state endpoint for good. That predates this PR, and it's in `docs/plan.md`'s follow-ups.
  - **A malformed record blocks removal:** every record cap-deploy or reopen writes is accepted, so only a hand edit makes one.
  - **Run remove only when no other cap-deploy run is going** (the verifier's re-check). The re-read sees a bootstrap whose apply
    had started, since the mark is written before the apply and the state after it. It can't see one whose apply starts after the
    re-read, once remove has decided to skip. That would take a lock. The Job runs one run at a time, so it's a one-time submit
    beside the Job that could hit it, as remove ran in this proof. A follow-up in `docs/plan.md`: remove refuses while
    `cap-deploy-<env>` has an active run, as reopen does.
  - **`init` can write, in a dry run too** (found in the coach's proof check; it predates this PR). The pg backend's `init` creates
    the state schema, `public.global_states_id_seq`, the states table and its index when they're missing
    (`internal/backend/remote-state/pg/backend.go:105-145` @v1.17.1), and cap-deploy doesn't pass the `skip_*` options. So every
    stage's `init`, in any mode, can create them in `cap-tfstate`. Remove's "writes nothing" holds for the workspace, not for that
    database. By that source, step 4's dry run below made them, which wasn't checked. Its `state list` ran after that `init` and still
    found no state, and the real removal purged the project.

### Tests
- **`ops/tests/test_deploy.py`:**
  - **The fakes:** bundle roots now exist until their bundle's destroy removes them, so "never deployed" is a root that was never
    there. Removals read environment prod's record.
  - **Remove:**
    - a partial install: core and admin destroyed; Terraform's state missing with the field null, so skipped; telemetry and evals
      with no root, not even validated;
    - a missing state after an apply started: a stop, nothing after it;
    - no state project with the field null: skipped without asking Lakebase. With an old record it isn't skipped;
    - the partial dry run: no root made, and the skip shown;
    - the skip's safety: a record saying null with a state that exists still gets the state destroyed;
    - a record marked since it was first read stops the skip, with a state project and without one;
    - a record re-pointed during the removal (another release, another environment) stops the skip, in both branches;
    - a state project that can't be read: its class only;
    - every bundle's kit root pinned to `bundle_root`;
    - a record of another release or another environment, refused in both modes;
    - the existing removal tests, now with roots.
  - **Bootstrap:**
    - a new record stays null when nothing is applied;
    - the marker is written before the first apply's command, once, through a retry;
    - a refused plan leaves it null;
    - a record from before the field gains it;
    - a marker already set is never moved;
    - a record that changed before the first apply stops the run;
    - a marker that isn't a time or null is refused.
- **`ops/tests/test_bootstrap.py`:** the agreement table gains null, a time, a non-string and an empty string, and reopen keeps the
  marker, a time included. Reopen's preview names remove mode's limit for a record without the field only (absent, null, a time).
- **Mutation probes** (`~/.cap-dev/tmp/m17/r2a5/mutants.py`, each file restored with `git checkout`): **15 of 15 killed**
  (`mutants-run.txt`). Their selection passes unmutated: 146 tests. Each guard below was dropped or bent in turn:
  - the root check before validate;
  - an old record read as never applied, and every record read as never applied;
  - the no-project skip;
  - the missing-state skip;
  - the release check;
  - the environment check;
  - the marker before the apply;
  - the marker moved when set;
  - a new record without it;
  - `read_record`'s optional fields;
  - the marker's type check;
  - the marker's re-read;
  - the notebook's optional field and its type.
  - These ran on the first revision.
  - **The review revisions' guards, run on `821d2ea`: 8 of 8 killed** (`~/.cap-dev/tmp/m17/r2a5b/`, `mutants-run.txt` and
    `mutants-owed-run.txt`; their selections pass unmutated):
    - the re-read in the state branch, and in the no-project branch;
    - the re-read's release and environment check;
    - the state project's other errors read as no project;
    - an empty time accepted, by cap-deploy and by the notebook;
    - the skip moved above the state list's exit code;
    - reopen's preview condition.
    - The notebook's empty-time mutant ran on a `-k` selection: the whole of `test_bootstrap.py` took the host below 500 MB, and the
      disk guard stopped it.
- **Hosted CI** runs the full suite on the PR (ops-tests on 3.12, the bootstrap job on 3.10). Its first run caught a test the local
  selection missed: the dry run's two `install_record` steps. That's fixed.

### Proof (harness-deployment-v4, 2026-11-24, as the admin and cap-ci; Austin's go "All steps + fresh install"; PR #198)
Scratch files: `~/.cap-dev/tmp/m17/reopen-proof/` (`proof.sh`, every run's output, each record read with its SHA-256).
- **The releases:**
  - B = `5bede4b` (#197's head, anchor `1e9c532a…`), whose install v4 held, `finished`;
  - C = `f79441f` (this PR's head when the proof ran, anchor `c910d2f7…`), built and verified locally (719 files).
  - **What changed after it** (`821d2ea`, the verifier's re-check): the re-read gives no skip on a record that names another release
    or environment, and reopen's preview gains its sentence for records older than the field. Neither is on the proof's paths.
    Steps 4 and 5 re-read a record that still named C and prod. Steps 1, 2 and 6 never call the re-read, and the preview isn't on
    install's path. So no new run is needed.
- **The go:** Austin gave one go for all six steps. Each dry run was read by me, seconds before its removal, not by Austin. Clean room
  4a gets a go per destructive step.
- **1. C refused against B's record.**
  - Prepare C (`409489274642143`): no TODO, FIX or STOP, and C stored.
  - Remove's dry run with C (`1087428778954710`) ended RUN_EXECUTION_ERROR with `refused`: "environment prod's install is release
    1e9c532a… (commit 5bede4b…), finished, and this run's release is c910d2f7…", before any stage. No bundle or Terraform step ran,
    and the record's SHA-256 was unchanged (`9b06e83a…`).
- **2. B's install removed with B.**
  - Prepare B again (`678561842482848`): no TODO, FIX or STOP.
  - The dry run (`388512110515362`) listed evals 24, telemetry 8, Terraform 89 (11 kept),
    admin 2, core 19, the project and the record, as #197's had.
  - The removal (`355314325120323`) succeeded: each bundle destroyed and its root gone, Terraform's destroy plan "0 to add, 0 to
    change, 89 to destroy" with the state empty after, `projects/cap-tfstate` purged, the record deleted.
- **3. C's partial install.**
  - The Job was reset to C's own `deploy_job()` spec, then run-now with `--stages core,admin` (`920862304697584`): core 20 creates
    and admin 2, both re-plans all skip, the app ACTIVE and SUCCEEDED.
  - The record: `started`, release C, **`terraform_apply_started_at: null`**.
- **4. C's removal dry run** (`740368176655844`):
  - `install_record` found, started, "terraform": "never applied";
  - **evals and telemetry: `root_exists: false`, "no bundle root: never deployed", not even validated;**
  - **`terraform_never_applied`**: "no state was ever written, and the install record says Terraform never applied";
  - admin would delete 2, core 19 (`cap_tfstate_project` unbound and deleted last), the project and the record.
  - **A listing after it** (`workspace get-status` as the admin, run straight after the dry run): the evals and telemetry roots
    absent, admin's and core's DIRECTORY. The dry run made no root.
    - This read is in the session's log only; `proof.sh` didn't save it to a file. The loop printed "absent" on any error, so
      admin's and core's DIRECTORY in the same loop is what shows the read worked.
    - The empty `.bundle/<name>` parents weren't listed. C's install has since remade the roots, so neither can be read again.
      Before clean room 4a, `proof.sh` gets a `roots` command that writes its listing to a file.
- **5. C's partial install removed** (`974362059451939`), SUCCESS:
  - evals and telemetry skipped (no root), Terraform skipped (never applied);
  - admin destroyed ("Destroy: 1 deleted"), core unbound then destroyed, both roots gone;
  - the project purged, the record deleted.
  - Afterwards the record "doesn't exist" (`record-after-c-remove.json`; that is the API's answer, so the admin's profile could
    read). The same `get-status` loop printed all four roots absent (the session's log, as above). No root in it answered
    DIRECTORY, so the loop alone doesn't show its reads worked. cap-deploy's `admin_root` and `core_root` steps say the same, and
    evals' and telemetry's roots were absent at step 4.
- **6. The notebook's install of C** (notebook run `405828137646741`, Job run `336133802796624`; 333 s of the notebook's watch, the
  Job's run 320 s).
  - **What it started from:** none of the kit's deployed objects. The bootstrap's own stayed, as after #193: the identities,
    `cap_ops`, `cap_secrets`, the inputs, the published config and the Job.
  - **The widgets** kept `confirm=yes` and an `adopt` value from earlier runs. Neither changed a row. Install checks without writing,
    and `confirm` acts only when prepare writes (`step1_access`, `env_inputs`). `adopt` acts only on an SP with no record, and all
    four had one (ALREADY).
  - **What it did**, with no row a TODO, FIX or STOP:
    - the record written `started`;
    - core 20 and admin 2 created;
    - Terraform imported the published config (`f2c02979-…`), planned 99 creates and the config's update, **wrote
      `terraform_apply_started_at` (17:03:58Z) just before its apply**, applied, and its final plan was "No changes";
    - telemetry 8 and evals 24 created, both re-plans all skip;
    - the record `finished`, and install's record row "release c910d2f792e2, finished".
  - **This closes #190's open item:** the notebook's install, alone, ran an install with no kit objects deployed to finished.
- **Token scans:** 0 token-like strings in every cap-deploy log and the install's full notebook output (`nbout-405828137646741.json`).
- **The Job's runs afterwards** (`job-runs-after-198.json`): 8, which are the 6 before plus C's prefix and C's install.
- **Afterwards:**
  - A's and B's stored copies, the uploaded zips and the proof's notebook were removed;
  - the volume holds C's stored release, which the Job's spec names, and `config`;
  - v4 runs release C's install, `finished`.

## PR-2a-6: people get USE_CATALOG on the adopter's catalog additively; Terraform stops managing it
Clean room 4a's to-do: "settling whether Terraform's `catalog_users` create took over the admin's other privileges". It did. Design:
`~/.cap-dev/tmp/m17/catalog-access-design.md` rev 1, with the coach's changes ("build with changes"). Austin, 2026-11-24 (asked):
"Additive step in cap-deploy", and restore v4's admin privileges "after the fix lands".

**What was found:**
- **The mechanism:** `databricks_grant`'s Create (provider v1.140.0, `catalog/resource_grant.go:19-89`,
  `replacePermissionsForPrincipal` and `diffPermissionsForPrincipal`) reads the securable's grants. It sends a change that adds the
  listed privileges and removes every other direct privilege the principal holds.
  - The plan shows a plain create, so cap-deploy's create-only rule couldn't see the revoke.
  - Every later plan treats another grant to that principal as drift, which Terraform would revoke.
- **v4's audit** (`system.access.audit`; UC events carry `workspace_id` 0; masked rows in `~/.cap-dev/tmp/m17/catalog-users-audit.txt`):
  - **2026-11-22T09:46:13Z:** vending gave the admin `ALL_PRIVILEGES` and `MANAGE` on the catalog;
  - **2026-11-23T17:20:44Z:** the kit's first apply, `catalog_users["<admin>"]`, sent `add USE_CATALOG`, **`remove ALL_PRIVILEGES,
    MANAGE`**;
  - **2026-11-24T02:01:06Z:** #193's destroy removed `USE_CATALOG`, and I restored `USE_CATALOG` only, at Austin's choice (03:31:03Z).
  - The admin noticed nothing, because FE metastores make everyone a metastore admin.
- **Dev's audit** (`~/.cap-dev/tmp/m17/catalog-users-audit-dev.txt`): the only removals on dev's catalog are three by the admin's own
  hand on 2026-11-11, for another SP. None came from cap-ci. Dev's catalog is the admin's own.
- **The scope:** of every `databricks_grant` in the module, only `catalog_users` puts people and groups on a securable the kit doesn't
  own. Every other one is on a kit-made schema, table, volume or service, or for a kit SP. `admin_app_catalog` is the kit's own app
  SP. The kit SPs' catalog grants equal the bootstrap's (`CI_CATALOG_GRANTS` = `catalog_ci`'s four).

**What changed:**
- **Terraform** (`infra/terraform/workspace/main.tf`):
  - `resource "databricks_grant" "catalog_users"` becomes `removed { from = databricks_grant.catalog_users; lifecycle { destroy =
    false } }`. That forgets every old instance and leaves its grant.
  - At Terraform 1.17.1, `from` takes a configuration address with no instance key (`internal/configs/removed.go:44-54`), so one
    block covers every `for_each` instance. The plan JSON calls it `["forget"]` (`internal/command/jsonplan/plan.go:992-993`).
  - **The block stays for good:** without it, a state still holding instances would plan their destroy, which revokes. Apply mode
    (PR-2b) needs the same forget exception.
  - `output "catalog_users"` lists the principals, the old local unchanged: kit.yaml's five lists minus the kit SPs' IDs.
- **cap-deploy** (`ops/cap_kit_ops/deploy.py`):
  - **`catalog_access`** reads the principals from the saved plan's `planned_values.outputs.catalog_users.value`, which is known at
    plan time. Anything that isn't a list of non-empty strings is a refusal.
  - **The catalog** is `bundles/core`'s `catalog` variable, read from the same kit.yaml.
  - **The check:** for each principal, its effective privileges on the catalog
    (`GET /api/2.1/unity-catalog/effective-permissions/catalog/<cat>`, which counts groups and parents). `USE_CATALOG` or
    `ALL_PRIVILEGES` means it's already there.
  - **Plan mode** only reads (`would_grant`).
  - **Bootstrap**, after the final plan exits 0 on every path (nothing to apply and a retry included), sends one PATCH whose changes
    only `add` `USE_CATALOG`, then reads it back. A re-run of the same release finishes a grant a failed run left.
  - **Errors:** by class only, naming the principal being read.
  - It runs as cap-ci, which holds `MANAGE` on the catalog.
  - **Remove mode** sends nothing, and says the grants stay.
  - **Older states:** bootstrap allows `forget` for exactly `databricks_grant.catalog_users[*]`, the one forget it allows. It's
    printed as `terraform_forget`, and an apply runs for forgets alone. Remove mode keeps `catalog_users` in `KEPT_IN_PLACE` for those
    states.
- **Docs:**
  - `docs/quickstart.md`'s CLI path: step 4 gains an add-only block over `terraform output -json catalog_users`, read line by line, so
    a group name with spaces works. The permissions table says who adds it.
  - `infra/terraform/workspace/README.md`, Identities: why Terraform doesn't grant it, and which applies need the block.
  - **kit-admin** (the verifier and the plan keeper): install step 4 runs the block after the apply, and the access recipes ("who may
    call the models", "who reads the results") ship by Terraform, then the block, with `USE_CATALOG` in their Done-when.

**Limits:**
- **Groups:** a workspace-local group can't take UC grants. That already failed under Terraform, and the stop names the principal.
- **Every apply outside cap-deploy's bootstrap needs the block after it**, until apply mode (PR-2b) runs `catalog_access`. That
  covers CI's applies (an adopter's, and dev's until PR-6b) and any apply from a terminal. Without it, a principal added to a list gets
  its grants inside the catalog but no `USE_CATALOG`. The README, the quickstart and kit-admin's recipes say so.
- **The forget exception is tested by fakes only.** Proving it on v4 would need C's Terraform again, which would revoke the admin's
  privileges a second time. Dev's merge apply proves the `removed` block itself.
- **Older partial installs** that reach Terraform again forget their old instances, which is allowed. Their grants were already made
  by Terraform's create, with whatever it removed.

### Tests
- **`ops/tests/test_deploy.py`:**
  - **The fakes:** every fake plan carries the output, and the fake client gets a permissions API (`Permissions`: effective privileges
    per principal, PATCHes recorded).
  - **New cases:**
    - add-only after the final plan, only for the principal lacking it, with the admin's other privileges untouched and the core
      catalog;
    - `USE_CATALOG` or `ALL_PRIVILEGES` already held means no PATCH;
    - plan mode only reads;
    - the grant runs with nothing to apply, and after a retry;
    - a failed final plan grants nothing;
    - a grant that doesn't read back stops the run;
    - read and PATCH errors by class only;
    - an older state's forgets are applied and listed, while any other forget, a look-alike address included, is refused;
    - the output missing, a string, an empty name, or not text;
    - remove mode and its dry run make no permissions call.
  - The kept-addresses test now requires the `removed` block with `destroy = false`, and no `catalog_users` resource.
- **`infra/terraform/workspace/tests/kit.tftest.hcl`:** the output equals the local, isn't empty, and holds no kit SP. Both tftest
  files pass locally: 43 in `kit.tftest.hcl`, plus `env_kit.tftest.hcl` with `-var environment=dev`, as config-check runs it.
- The full ops suite passes locally: 422.
- **Mutation probes** (`~/.cap-dev/tmp/m17/r2a6/mutants.py`, `mutants-run.txt`): **12 of 12 killed**, each restored with
  `git checkout`:
  - the PATCH also removing;
  - `ALL_PRIVILEGES` not counted;
  - every principal granted;
  - plan mode writing;
  - the read-back dropped;
  - the forget exception widened;
  - forgets alone applying nothing;
  - the grant only after a create;
  - remove mode granting;
  - the output's type unchecked;
  - the catalog not from core;
  - errors printing their text.

### Proof (harness-deployment-v4, 2026-11-24, as the admin and cap-ci; Austin's go "All four steps"; PR #203)
Scratch files: `~/.cap-dev/tmp/m17/catalog-proof/` (`proof.sh`, every run's output, and every grants read and audit query, saved).
- **The releases:**
  - C = `f79441f` (anchor `c910d2f7…`), whose install v4 held, `finished`;
  - D = `61d1705` (this PR's head when the proof ran, anchor `1e642cf0…`), built and verified locally (720 files).
- **Before:** the admin's direct grant on the catalog was `USE_CATALOG` only (`grants-before.json`, `effective-admin-before.json`),
  the state left by the kit's first apply and #193's restore.
- **1. C's install removed with C.**
  - The dry run (`892604259799144`, 49 s) listed `databricks_grant.catalog_users["<admin>"]` among the `state rm` addresses. Evals 24,
    telemetry 8, admin 2 and core 19 were as #198's.
  - The removal (`1091477794445515`, 100 s) succeeded:
    - `terraform_state_rm` of `catalog_users["<admin>"]`, and 89 destroyed with the state empty after;
    - the project purged and the record deleted;
    - all four roots absent (`roots-after-c-remove.txt`).
  - **The admin kept `USE_CATALOG`** (`grants-after-c-remove.json`).
- **2. The admin's `ALL_PRIVILEGES` and `MANAGE` restored,** as the admin (19:54:00Z), and read back directly (`grants-after-restore.json`).
  v4's metastore owner is `account users`.
- **3. A scratch SP, `cap-scratch-reader`** (SCIM `74539431830241`, application `667a3418-…`), created as the admin.
  - Its effective privileges on the catalog were only `READ_METADATA` from the metastore, so no `USE_CATALOG`
    (`effective-sp-before-install.json`).
  - The stored kit.yaml's `terraform.eval_readers` gained it, read back (`kit.yaml.before`, `kit.yaml`). It's on v4's removal list.
- **4. D prepared** (`36523979673625`): no TODO, FIX or STOP. kit.yaml was KEPT, with the row's new wording ("it was edited, or a
  widget changed since it was written").
- **5. The notebook's install of D** (notebook run `851183544749700`, Job run `185140949672742`, 19:57:20Z to 20:02:48Z):
  - **Terraform:**
    - imported the published config;
    - planned 105 creates and the config's update, **no `catalog_users` address**: 99 before, minus `catalog_users`, plus the scratch
      SP's 7 eval-reader grants;
    - wrote the marker before its apply, applied, and its final plan was "No changes".
  - **`catalog_access`:** `"granted": ["<scratch SP>"], "already": ["<admin>"]`.
  - The record says release D, `finished`.
  - 0 token-like strings in the cap-deploy log.
- **After** (`grants-after-install.json`, `effective-*-after-install.json`):
  - **the admin still holds `ALL_PRIVILEGES`, `MANAGE` and `USE_CATALOG` directly;**
  - the scratch SP holds `USE_CATALOG` directly;
  - the kit SPs' catalog grants are back.
- **The audit since the restore** (`audit-since-restore-3.txt`, read 20:17Z: rows lagged about 15 minutes, and the 20:05Z read held only
  the restore). **Only adds, and no `remove` for anyone:**
  - 19:54:01Z, the admin adds its own `ALL_PRIVILEGES` and `MANAGE` (step 2);
  - 20:01:57Z to 20:02:05Z, cap-ci adds `USE_CATALOG` for the four kit SPs (Terraform's `catalog_*` creates);
  - 20:02:32Z, cap-ci adds `USE_CATALOG` for the scratch SP (`catalog_access`'s PATCH).
- **v4 now runs release D's install, `finished`.** The volume holds C's and D's stored releases, and the Job's spec names D's.

**Dev's PR plan** (terraform-workspace #174, on #203): `databricks_grant.catalog_users["<developer>"] will no longer be managed by
Terraform, but will not be destroyed (destroy = false is set in the configuration)`, one forget. The rest reads "Plan: 0 to add, 0 to
change, 0 to destroy. Changes to Outputs." with `catalog_users = ["<developer>"]`. Terraform 1.17's summary line doesn't count
forgets; the warning block lists them.

## PR-2a-7: bootstrap and remove run only as a run of cap-deploy-<env>
The verifier's race from #198's re-check: remove's re-read of the record can't see a bootstrap whose apply starts after it. Clean room
4a's to-do. Design: `~/.cap-dev/tmp/m17/active-run-design.md`.
- **Rev 1 refused beside other active Job runs.** The coach said "rethink, narrowly": a removal by one-time submit is invisible to a Job
  run's check, and "no Job, go on" is a bypass.
- **Rev 2**, with the coach's changes ("build with changes") and the plan keeper's ("yes, with changes": the notebook's `remove` mode
  becomes PR-4b-4, and the proof is lighter).

**What changed:**
- **The rule:** bootstrap and remove, a dry run included, refuse unless this process is a RUNNING run of the one `cap-deploy-<env>`
  Job tagged `cap_kit: bootstrap`. That Job's `max_concurrent_runs: 1`, enforced by the service, then keeps any two write runs from
  overlapping, with no lock of the kit's own to go stale.
  - The coach weighed the alternatives. The install record as a lock isn't atomic: its updates are plain overwrites. An exclusive-create
    lock file is atomic, but a timed-out run never releases it.
  - Plan mode stays free: Terraform takes its own state lock (`-lock-timeout=120s`).
- **The check** (`job_run_check`, right after the start step, before anything is unpacked or written):
  - **Inputs:** `--job-run` must be given and be digits. An unresolved `{{job.run_id}}` is refused, as is any other value.
  - **The Job:** `jobs list` by name, filtered to the tag, must give exactly one.
  - **`runs/get` of the run:** its `job_id` is that Job's, its state is RUNNING, and its effective `job_parameters` (each one's `value`,
    or else its `default`) equal this process's mode, dry run and discard-history.
  - **The Job's spec** (`jobs/get`, the task's literal parameters) names this process's `--release-zip`, `--release`, `--env` and
    `--config`. So two bootstraps of different releases can't overlap (gap 79), and a submit that copies a running run's ID with
    another release or mode is refused.
  - **This guards against mistakes, not spoofing.** A submit given a running run's ID and the same values would pass. Only admins can
    run as cap-ci.
  - **The Job runs one at a time** (`max_concurrent_runs: 1` in `jobs/get`), or the write mode is refused. That's the rule's premise,
    and a hand edit between installs could undo it (the verifier). The notebook's install resets the spec.
  - **A Jobs read error** is refused by class, saying that cap-ci reads the Job as a member of admins, which the bootstrap adds.
  - `--job-run` must be ASCII digits: some Unicode digits convert to the same run.
- **Remove's intent** (the coach):
  - at its start it refuses with any other run of the Job RUNNING, PENDING, QUEUED or BLOCKED, and names each;
  - at its end it names any run queued while it ran (`queued_after`), which will bootstrap afresh. Any error there is reported by
    class and doesn't fail the finished removal;
  - bootstrap goes on beside a queued run, because the queue orders them.
- **The flags:**
  - `--dry-run` and `--discard-history` take `true` or `false`, or nothing for true (older argv parses as before);
  - anything else, an unresolved `{{job.parameters.dry_run}}` included, is argparse's error;
  - `--mode` must be plan, bootstrap or remove, so an unresolved `{{job.parameters.mode}}` is refused.
  - The start step prints the run's own values (mode, dry run, discard-history, job run), and `job_run` prints what it checked.
- **The notebook** (`ops/bootstrap.py`):
  - **The Job's spec:** `deploy_job` gains Job parameters `mode` (default `bootstrap`), `dry_run` and `discard_history` (default
    `false`). The task's parameters become `--mode {{job.parameters.mode}} --dry-run={{job.parameters.dry_run}}
    --discard-history={{job.parameters.discard_history}} --job-run {{job.run_id}}`. A run-now picks the mode with `job_parameters`
    and never overrides argv: it isn't known whether `{{job.run_id}}` resolves inside a `python_params` override, and in task
    parameters it's what `bundles/evals` already uses. install's field-by-field read-back covers the new fields.
  - **`start_and_watch` stops rather than watching** an active run whose `mode` is `remove`, read from `runs/list` or else
    `runs/get`. It starts nothing, and its message says when that run is a dry run.
- **One-time submits** of a write mode are refused from now on. Until PR-4b-4's notebook `remove` mode, a removal is a `run-now` with
  `job_parameters` `{"mode": "remove", "dry_run": "true", "discard_history": "true"}`, then `dry_run` `false`. Plan mode by submit
  still works.

**Limits:**
- Two one-time submits of plan mode can run at once. They only read.
- **A Job run can't pick `--stages`** (the verifier): a bootstrap through the Job runs every stage. A deliberate prefix install, like
  #198's proof step 3, needs another way, such as a `stages` Job parameter, when a proof needs one.
- A cap-deploy from a release before this one has no check: v4's Job today runs D's.

### Tests
- **`ops/tests/test_deploy.py`:**
  - **The fakes:** a Jobs API (`Jobs`): the one tagged Job, its spec from the run's argv, the run RUNNING with its parameters, and the
    active runs per call. `deploy_run` gives every write-mode run `--job-run`.
  - **New cases:**
    - refused before any command, in both write modes: no `--job-run`, a run of another Job, a run not RUNNING, no such run, other
      parameters, a spec naming another release, two Jobs, none, and an untagged one;
    - a Jobs read error by class;
    - unresolved values fail closed;
    - the flags' forms;
    - a matching run passes and says what it checked;
    - plan mode reads no Job;
    - a removal beside a RUNNING, PENDING, QUEUED or BLOCKED run is refused;
    - a bootstrap beside a queued run goes on;
    - a removal names a run queued while it ran.
- **`ops/tests/test_bootstrap.py`:** the Job's parameters and task argv; install stops on a removal, RUNNING or QUEUED, with the
  parameters from `runs/list` or from `runs/get`; and install still watches a bootstrap run.
- **After the verifier** (`eec4c03`):
  - a Job allowing two runs at once, or not saying, is refused;
  - Unicode digits as a run ID are refused;
  - an error naming the runs queued since is reported and the removal stands;
  - install says a dry run is one.
- The full ops suite passes locally: 468.
- **Mutation probes** (`~/.cap-dev/tmp/m17/r2a7/mutants.py`, `mutants-run.txt`): **15 of 15 killed**, each restored with
  `git checkout`:
  - no `--job-run` accepted;
  - an unresolved run ID accepted;
  - any run state accepted;
  - the parameters, or the spec, not compared;
  - two Jobs accepted;
  - the tag not checked;
  - another Job's run accepted;
  - remove beside other runs;
  - remove exempt from the check;
  - the flags taking any value;
  - the runs queued since not named;
  - errors printing their text;
  - the Job passing no run ID;
  - install watching a removal.
  - **After the verifier, 4 of 4 killed** (`mutants-fix.py`, `mutants-fix-run.txt`): the concurrency unchecked, Unicode digits
    accepted, `queued_after` catching only Databricks errors, and a dry run called a removal.

### Proof (harness-deployment-v4, 2026-11-24, as the admin and cap-ci; Austin's go "All four steps"; PR #207)
Scratch files: `~/.cap-dev/tmp/m17/job-proof/` (`proof.sh`, every run's output, the Job's spec before and after).
- **The releases:**
  - D = `61d1705` (anchor `1e642cf0…`), whose install v4 held, `finished`;
  - E = `d1e1d1d` (this PR's head when the proof ran, anchor `02a76763…`).
- **1. D's install removed with D**, by one-time submit, which D's code still takes.
  - The dry run (`801590080453029`, 54 s) listed evals 24, telemetry 8, admin 2 and core 19, the project and the record, plus
    `catalog_access` kept. There was no `catalog_users` address: D never made one.
  - The removal (`525580777858739`, 97 s) succeeded: Terraform's destroy plan "96 to destroy" with the state empty after, the project
    purged, the record deleted, and all four roots absent (`roots-after-d-remove.txt`).
  - **The admin's `ALL_PRIVILEGES`, `MANAGE` and `USE_CATALOG`, and the scratch SP's add-only `USE_CATALOG`, stayed**
    (`grants-after-d-remove.json`).
- **2. E prepared** (`388383888513249`): no TODO, FIX or STOP, and E stored. **Then a one-time submit of E's `--mode remove --dry-run`**
  (`959288886393417`, 34 s) ended RUN_EXECUTION_ERROR with the refusal "--mode remove runs only as a run of the Job cap-deploy-prod,
  which runs one at a time: start it from the bootstrap notebook (install), not as a one-time submit". Its log holds only the start
  step (`job_run: null`) and the refusal: no release, tools or stage step.
- **3. The notebook's install of E** (notebook run `841074325726786`, Job run `1028463197310991`, 294 s):
  - **The Job's spec** after it holds the three Job parameters, the task's `{{job.parameters.*}}` and `--job-run {{job.run_id}}`, and
    `max_concurrent_runs: 1` (`job-after-install.json`).
  - **The run's check:** `job_run` `{"ok": true, "run": 1028463197310991, "state": "RUNNING", "mode": "bootstrap", "dry_run":
    "false", "discard_history": "false"}`. `{{job.run_id}}` and the defaults resolved, with no overriding parameters.
  - **The install:** Terraform's 105 creates and the config's update; `catalog_access` already for both principals; the record E's,
    `finished`.
- **4. A run-now of E's Job** with `job_parameters` `{"mode": "remove", "dry_run": "true", "discard_history": "true"}`
  (`337304199818359`, 44 s), SUCCESS:
  - the check: `job_run` `{"ok": true, "run": 337304199818359, "state": "RUNNING", "mode": "remove", "dry_run": "true",
    "discard_history": "true"}`, with no other run going;
  - then only the would-delete lists (evals 24, telemetry 8, admin 2, core 19, the project, the record) and `done` `dry_run: true`.
- **Token scans:** 0 token-like strings in every cap-deploy log.
- **v4 now runs release E's install, `finished`.** The Job's spec names E's stored wheel and takes Job parameters. The volume holds D's
  and E's stored releases.

## Clean room 4a follow-up 3: a failed apply shows the warehouse's errors (gap 82)
**Claim:** when a bootstrap's Terraform apply fails, cap-deploy shows the warehouse's own error for each statement that failed. The
provider says only "statement failed to execute: FAILED".

**What it does:**
- **When:** after each apply that Terraform ran and that failed, the first and a failed retry. An apply with no Lakebase credential
  never ran Terraform, so nothing is read.
- **What it reads:** cap-ci's FAILED statements since that apply started, from query history (`/api/2.0/sql/history/queries`,
  filtered by cap-ci's user ID, `FAILED` and the time range).
  - **Any warehouse:** Terraform runs on kit.yaml's top-level `warehouse_id`, which a bundle's value can differ from. cap-ci's ID
    and the window are narrow enough (the verifier and the plan keeper).
  - **The page:** one page of 50, newest first, with `more` when there are others.
- **What it shows:** step `terraform_failed_statements`, with each statement's type, the table or view it created (from the
  statement's `CREATE … TABLE|VIEW <name>` head), and the error's class. When an error has no class, it shows the error's first
  line, cut at 200 characters.
  - It never shows the statement's text. An error's first line can quote the kit's own DDL (a column, or a parse error's "near").
  - When none are found, it says the failure may not be a SQL statement's (most of what the apply manages isn't), or that query
    history hasn't caught up. There's one read, and no wait.
- **Nothing here stops the run:**
  - a failed read, a page of the wrong shape or an entry that isn't a mapping is shown by class, and the retry, or the stop, comes
    next as before;
  - without a user ID, nothing is read, since the filter would drop away.
- **Limit:** the SDK retries a throttled read (429 or 503) for up to 300 s before giving up, which fits within the Job's timeout.

**The source facts it rests on:**
- **On `harness-sandbox-test` (2026-11-26):** query history kept the failed cap-ci's statements after the SP was deleted. The same
  filter, sent as dotted query parameters, returned 4a's five failures with `[UC_HIVE_METASTORE_DISABLED_EXCEPTION] …`.
  - The 27 statements in that window were all cap-ci's, so the user filter's effect wasn't shown live.
  - The SDK's `QueryHistoryAPI.list` sends the same dotted keys (databricks-sdk 0.168.0 `_base_client.py` `_fix_query_string`,
    the verifier).

**Tests (`ops/tests/test_deploy.py`, 10 new; 538 ops tests pass):**
- **What's shown:** the class alone, or the first line without one, and never the statement or later lines.
- **The filter:** cap-ci's own ID and `FAILED`, with no warehouse. The window runs from before the apply ran to the read, on a
  counter clock the fake runner also ticks when Terraform applies.
- **A failed retry** reads again from its own start.
- **No read:** after a successful apply, after an apply Terraform never ran, or without a user ID.
- **Shown by class, with the run going on:** a refused read, a list, or a non-mapping entry.
- **None found:** one read, and the neutral note.
- **A full page:** `more`.

**15 of 15 mutants killed:**
- either read dropped;
- the user filter dropped;
- the window started at the read;
- the retry reusing the first start;
- the start taken after the apply (the verifier's second round);
- the message shown with a class;
- the statement's text;
- the error's text;
- a read on success;
- the user-ID guard dropped;
- a narrower except;
- a read when Terraform never ran;
- `more` dropped;
- the note dropped.

**Not proved in a workspace:** the error is transient (4a's timed re-run saw none), so no real failed apply ran this code.

## PR-10a: the change-set format, as pure functions (2026-11-27; the owner's go on the design, plan.md M17 Phase 3)
**Claim:** `ops/cap_kit_ops/changes.py` holds PR-10's format and every check the owner set for it, tested, before anything reads a
workspace. 10b wires it into cap-deploy's plan mode; PR-2b's apply mode applies it.

**What it holds:**
- **The allowlist** (`root_of`), for environment `<env>`:
  - `config/<env>/`: exactly the four inputs. `REQUIRED` equals cap-deploy's `INPUTS`, and every name in its `NOT_INPUTS`
    (`identities.json`) is refused, by a test;
  - `evals/harbor/envs/<env>/`: exactly `accepted.yaml` and `prices.yaml`, the gate's per-environment inputs, plus own-work suites
    `suites/<name>.yaml` and their profiles `suites/<name>.profile.yaml`. A suite name has no dot, so `<name>.profile.yaml` is always
    the profile `gate.py` `suite_profile` reads beside the suite;
  - `evals/harbor/tasks/<repo>/**`;
  - `skills/<name>/v<N>/**`.

  Plain segments only. Anything else is refused: `bundles/`, `infra/`, `ops/`, the eval code, another environment, any other file
  under config or envs, a `.` or `..` under any root, a segment starting with `-` (a tool would read it as a flag), a `.git` folder in
  any case, absolute paths, backslashes.
- **Digests:** `manifest` writes build_wheel.py's MANIFEST lines (`<mode> <sha256> <path>`, sorted), and `digest` is their
  SHA-256. A test feeds the manifest to cap-deploy's vendored `build_wheel.read_manifest`, which takes it line for line.
- **`load_change`:** `change.json` (format 1) and `files/`, every byte checked:
  - `change.json` a regular file of at most 1 MB, with no repeated key at any level;
  - exact keys at every level, `base` and `tree` included;
  - the format an `int` (so `true` and `1.0` are refused), the id, and the environment;
  - `base` and `tree` as (release anchor, inputs digest);
  - ops `add`/`modify`/`delete`, typed, with a delete carrying only its path. A required input can't be deleted;
  - mode `100644`, or `100755` for a task's own scripts only;
  - each file regular, with no symlink on its way from the change set's folder (every parent is checked), its size read before the
    file is and at most that many bytes (plus one) read, its SHA-256 as listed, at most 1 MB, and UTF-8 under `config/` and `envs/`;
  - at most 20 MB in all;
  - nothing in `files/` that isn't listed for adding or modifying, a deleted path's file included.

  cap-deploy will call it on its own private copy (copy, then verify).
- **`apply_change(applied, applied_release, change, release, release_paths, *, env)`:**
  - **refuses a change for another environment or release:** its `env` must be the run's, and its `tree` must name the release this
    run deploys;
  - **re-checks every path, op and mode** against the run's environment, so a `Change` built without `load_change` gets the same
    rules;
  - **refuses a file where the inputs need a folder** (`fix/tests` beside `fix/tests/test_x.py`), a tree no disk can hold;
  - **refuses unless it starts from what's applied:** the release (otherwise "rebase") and the inputs digest (otherwise "rebase:
    another change applied first");
  - checks each op against what's there, keeps the four required inputs, and needs the result to give exactly `tree`;
  - an upgrade is a `tree` naming another release;
  - **`overlay_clashes`:** the overlay never shadows a release file, nor adds into a task or skill folder the release has.
- **`check_kit_yaml`:** the keys that name the install can't change ("remove the install and reinstall"): `catalog`,
  `workspace_host`, `workspace_id`, `account_id`, `kit_folder`, and the six identity IDs. As defense in depth beside #243's bundle-vars
  `reserved`, setting, changing or removing any of `catalog`, `kit_folder`, the four kit SPs' application IDs, `trial_secret`,
  `environment` or `kit_commit` under `bundles.<b>` is refused too. A test keeps `BUNDLE_IMMUTABLE` equal to bundle-vars' reserved keys
  that a bundle declares.
- **`check_task_toml`:** an overlaid `task.toml` is TOML with no `${` in any value. Harbor fills `${VAR}` in a task's env from the
  orchestrator's environment, and the provider passes it into the Sandbox (the verifier's find). Since #244 (`457b29e`, agy's) that
  environment is an allowlist holding no secret, and cap-trial's secret comes through a 0600 file, so this refusal is defense in
  depth.
- **`check_suite`:** an overlaid Harbor suite against the owner's allowlist.
  - **Allowed:** top-level `tasks`, `datasets`, `environment`; a task's `path`, or its `name` as a Harbor Hub package `<org>/<name>`,
    never both (Harbor refuses both); a dataset's `name`, `version`, `task_names`; `environment.force_build`.
  - **Refused, at every level:** `agents`, `import_path`, `kwargs` and `user_agent`. The last is a stated limit: an own-work suite
    can't have a simulated user yet, and only the release's own suites can.
  - **Task paths** resolve from `evals/harbor` into the release's task folders or the overlay's, with no scheme or escape, and must
    name a task that's there.
  - **Names:** a Hub name is `<org>/<name>`, each part starting with a letter or digit (so never `../..`); a dataset's name is a
    registry dataset or `<org>/<name>`.
  - **Malformed shapes are refusals, never a crash:** `tasks` or `datasets` that aren't lists, and keys that aren't text, in a suite
    or a profile.
- **`check_profile`:** only `gate.py` `load_profile`'s keys, kept equal by a test that reads `gate.py`.
- **`check_eval_suite`:** `bundles.evals.eval_suite` is a relative path from `evals/harbor`, with no `:`, since Harbor's `-c`
  fetches a URL, and no escape. It must be written plainly, as the shortest path from `evals/harbor` (equal to the `relpath` of
  what it resolves to): the gate's slot matches the suite string exactly, so `./suites/calibrated.yaml` or
  `../harbor/suites/calibrated.yaml` would start a slot with no baseline (the verifier's re-checks). It names one of two kinds of
  suite (the owner's rule):
  - a release suite under `suites/`, never a profile, and only one the release has;
  - an own-work `envs/<env>/suites/<name>.yaml`, never a profile, `accepted.yaml` or `prices.yaml`. That closes the verifier's polyglot:
    a `prices.yaml` the gate reads as prices, named as the suite Harbor would run, with an `import_path`.
- **`check_inputs(new, env, release_paths, load_yaml, eval_suite)`:** the data checks over the applied tree: `check_suite` on every
  own-work suite (the target included), `check_profile` on every profile, `check_task_toml` on every task's `task.toml`, and
  `check_eval_suite` on the target. The YAML parser is passed in, so the module imports no third-party code.
- **`report`:** the approver's diff, each changed path with its op and flags:
  - for kit.yaml (given the old and new, parsed): "access changed" naming each access key that moved, and "environment values
    changed" naming the rest. The access keys are the readers, writers and deployers, the model-service users and lists
    (`extra_model_services`, `developer_owned_model_services`), the secret recorders, grant policies, the trace table and row filter,
    `admin_app_name` (its SP gets the catalog and `cap_gateway`), `bundles.admin.admin_user` (CAN_USE on the command center) and the
    two review queues' reviewers. The reviewers' keys say what each list sees (the owner's ask): session reviewers the transcripts
    (developers' prompts, tool calls and the agents' replies, redacted and cut) of the sessions the online review flags or samples;
    integrity reviewers the passed eval trials with a suspicious integrity finding other than network, and the tool calls around
    each. Without the parsed kit.yaml, the line says its keys aren't named;
  - developer config changed; developer client pins changed; kill switch changed;
  - prices changed; accepted runs changed, or "the baseline returns to the last 3 runs" for a deleted `accepted.yaml`;
  - eval suite changed, and, given the YAML parser, what Harbor would download for it that the change set doesn't hold (Hub tasks,
    always the latest, and datasets with their version or "latest"), whose `task.toml` isn't checked here; verdict profile changed;
  - a mode change on any file (`mode 100644 to 100755`);
  - skill changed;
  - integrity scope changed, for a task's `[metadata] kit_repo` turning strictly `true` (as agy's #237 reads it) or its `source_repo`
    moving;
  - grader changed, for a task's `[verifier]`, `[environment]`, `steps` or `multi_step_reward_strategy`, its `tests/`, or its
    `environment/` folder, where a separate verifier also runs.

**Nothing here runs what it's given:**
- text is decoded;
- TOML is parsed with `tomllib`, imported only when it's needed, so the module still imports on Python 3.10 (the notebook's);
- YAML goes through the parser the caller passes. cap-deploy's choice and `harbor_job.py`'s own re-check are 10b's and 10c's.

**Limits, for 10b and 10c:**
- **A suite's Hub tasks and registry datasets download `task.toml`s these checks never see.** Their `${VAR}`s find no secret since
  #244's scrubbed environment, but their graders and setup are still unreviewed, and a Hub task can't be pinned (the allowlist has no
  `ref`), so what runs can change after approval. The diff lists every download so the approver sees it.
- `release_paths` must be the paths the deployed wheel ships: `evals/kit-tests/` is only in dev's wheel, so an adopter's suite naming
  a kit-tests task should be refused for naming nothing. It fails closed either way.
- Keys that tune monitoring (`terraform.sensitive_tool_pattern`, the alert thresholds and pause statuses) aren't access keys: the
  diff names them under "environment values changed".
- PyYAML keeps the last of a repeated key and expands merge keys, so what these checks see can differ from another loader's
  reading. 10c's `harbor_job.py` re-check, with Harbor's own loader, is the binding one.
- 10c also refuses an `eval_suite` outside those two places on a checkout install, not just with a change set (the owner's addition).
- The read-length check in `load_change` (a file that changes while it's read) has no test: it needs a race.

**Not proved in a workspace:** nothing to prove; it reads no workspace.

**Tests (`ops/tests/test_changes.py`, 212; 757 ops tests pass):**
- every allowlisted path, and 41 refused ones;
- the config inputs equal to cap-deploy's;
- the digest against `build_wheel.read_manifest`;
- a change set loaded and applied;
- 25 malformed `change.json` shapes, a repeated key, an executable task script (and the same mode refused elsewhere), a deleted
  file left in `files/`;
- symlinks (on the file, on a parent folder, as `change.json`), stray files, UTF-8 under config and envs (and a task's binary data
  passing), and the size limits;
- a change for another release or environment, a path, op or mode outside the rules given straight to `apply_change`, a file where a
  folder is, rebases, op mismatches, a lying tree digest, required inputs, and shadowing, against this tree's own release paths too;
- each immutable key, and each bundle override set and removed;
- an own-work suite passing, and 26 forbidden shapes at each level (junk shapes and bad names included);
- 7 task-path escapes;
- the kit's shipped suites passing, minus `user_agent`;
- the profile keys equal to the gate's;
- 26 `eval_suite` values, plus eight checks that each rule refuses on its own;
- `check_inputs` on a clean tree, and 12 bad trees (suites, profiles, `${` in a task's env, verifier env and steps, bad YAML and TOML,
  the polyglot);
- the diff's flags, `kit_repo` counted only when strictly `true`, the kit.yaml, suite, profile, `source_repo` and `environment/`
  flags, each of the four grader keys, the four added access keys, the downloads list, and a mode change.

`test_ops_wheel.py` now pins `changes.py` in the wheel. CI's ops-tests venv gains `pyyaml==6.0.3`, a test-only pin, for the shipped
suites. Its triggers gain every file the ops tests read:
- `bundles/*/resources/*.yml` and `infra/terraform/workspace/*.tf`, which #238's tests and remove mode's `prevent_destroy` test need
  (a gap #238 left);
- `evals/harbor/gate.py`, the suites, the tasks (`evals/**/tasks/**`) and `skills/**`;
- `docs/prerequisites.md` and `docs/quickstart.md`, for the pre-flight and step-2 goldens;
- `.github/workflows/*.yml`.

**Mutants:** 21 of 21 killed in the first round, and 52 of 52 after the verifier's fixes. After its two re-checks, **75 of 76
killed, and the 76th is equivalent:** checking paths against `change.env` instead of the run's `env` can't differ, since the
environment check comes first. The new ones:
- `eval_suite` left unnormalized, or only `normpath`-ed (which keeps a leading `..`);
- a profile's non-text keys left to crash, and an op of the wrong type left to crash `apply_change`;
- `apply_change` without its environment check, its op and mode re-check, its 100755 rule or its data check, or its file-folder
  check;
- a leading `-` or a `.git` folder allowed, or `.git` matched only in lower case;
- `tasks` or `datasets` that aren't lists left unguarded, non-text keys left to crash, dataset names unchecked, Hub names loosened;
- the downloads list dropped, a dataset's version left unshown, a mode change or an unparsed kit.yaml left unflagged;
- `admin_app_name` or `admin_user` left out of the access keys.

The earlier 52, re-run against this code:
- the config root opened to any file or a nested one, and the envs root opened to any top-level file;
- an own suite allowed nested, in any folder, or with a dot in its name; a `.` or `..` allowed (it first survived, until paths with
  `..` under the task and skill roots were added);
- the format taken as a bool, repeated keys allowed, `change.json`'s size unchecked;
- the SHA-256, stray-file, symlink (and symlink-on-the-file-only), mode, required-delete and UTF-8 (and UTF-8-for-config-only) checks
  dropped;
- each of `apply_change`'s six refusals dropped (tree release, path re-check, base release, base digest, tree digest, shadowing);
- an immutable key dropped, and the bundle overrides unchecked;
- `user_agent` allowed, a task's path and name both allowed, any name allowed, task paths unchecked, or URLs allowed in them;
- `eval_suite`'s `:` rule dropped, a release or own profile taken as a target, any envs file taken, or a suite folder path taken from
  the inputs;
- `check_inputs` skipping suites, profiles, bad YAML, `task.toml` or the target;
- `$` refused instead of `${`, and lists in a `task.toml` left unwalked;
- the client-pins, access, `source_repo`, steps and `environment/` flags dropped, the reviewers left out of the access keys, and
  what they see left unsaid;
- `kit_repo` counted when merely truthy;
- the manifest's field order changed.

## PR-10b: cap-deploy's `--change` in plan mode (2026-11-28; the owner's go on four decisions and the plain-YAML rule)
**Claim:** `--mode plan --change <folder>` shows what a change set would do to an installed environment, with every PR-10a check, and
plans every stage with the changed inputs. It writes nothing.

**What it does** (`ops/cap_kit_ops/deploy.py` `planned_change`, after the applied inputs' values pass):
- **Refuses up front:** `--change` with bootstrap or remove ("applying a change is PR-2b's apply mode"), and `--change` without
  `--config`.
- **Version 0** (decision 3, until 10d): the applied tree is `--config`'s four files. The applied release is the install record's,
  which must be this environment's and `finished`. With none, a started one, or a kit.yaml with no `kit_folder`, the run stops before
  any stage.
- **The copy** (decision 4): `copy_change` copies the folder into the run's private folder before anything reads it, and
  `load_change` reads only the copy.
  - A link is copied as a link, and `load_change` refuses it by name.
  - `os.walk` never descends into a linked folder. `Path.rglob` doesn't descend into one below where it starts, but follows the
    folder it starts from, so a linked `files/` is refused before the walk (the verifier: `files -> /` would have walked the whole
    container).
  - A file is opened without following a link or blocking, its type checked with `fstat`, and read only up to the bytes left, so
    one swapped (a link or a fifo) or grown during the copy can't pass the bound. That race has no test.
  - A fifo or any other type stops the copy. It's bounded at 10,000 entries and `CHANGE_JSON_MAX + CHANGE_MAX` bytes.
- **The checks:**
  - `apply_change` runs with the record's release as applied, this run's `--release` as the target, the run's `--env`, and the
    release MANIFEST's full path list as `release_paths` (decision 2);
  - then `check_kit_yaml` on the old and new kit.yaml, and `check_inputs` with the new kit.yaml's `bundles.evals.eval_suite`.
- **The parser** (decision 1) is Terraform's `yamldecode`, run only after the scan below:
  - **every YAML file is scanned first,** the applied kit.yaml too. `yamldecode` expands aliases without limit: the verifier's
    455-byte file, nesting aliases 9 wide and 8 deep, took 91 s and 5.7 GB in `terraform console`;
  - `parse_yaml` then runs one `terraform console` call in an empty folder (no init needed) for the applied kit.yaml and every YAML
    file under config and envs. Each document comes back base64-encoded: the console prints strings Go-quoted (`\x7f`,
    `\U000e0001`), which isn't JSON;
  - a file holding only comments and blank lines (spaces and tabs only: a non-breaking space is text to both) is an empty document,
    never sent: `yamldecode` refuses it, and PyYAML reads null, which the gate takes as no entries;
  - a file Terraform refuses is named "isn't YAML Terraform reads".
- **The `change` step:**
  - the id, `base`, `tree`, the file count;
  - `report`'s diff with kit.yaml's changed keys, never their values (a problem may quote the token it refuses);
  - `not_planned`: envs, tasks and skills, which reach no plan until 10c's wheel;
  - the problems.

  Any problem stops the run before any stage.
- **Then** the four new config files replace `--config`'s in the unpacked kit, the bundle values are read again with the same
  identity and host checks, and every stage plans with them.

**The plain-YAML rule** (`changes.check_plain_yaml`, run before the parse and again by `check_inputs` on every YAML file under config
and envs). Measured with Terraform 1.17.1 and PyYAML 6.0:

| YAML | Terraform's `yamldecode` | PyYAML's `safe_load` |
|---|---|---|
| `a: y` / `n: 1` | `true` / key `"false"` | `"y"` / key `"n"` |
| `on: yes` | `{"true": true}` | `{True: True}` |
| `a: 0777` | 777 | 511 |
| `a: 0o17` | 15 | `"0o17"` |
| `a: 1:30` | `"1:30"` | 90 |
| `a: 1_000` | `"1_000"` | 1000 |
| `true: 1`, `1: a` | text keys | a boolean key, a number key |
| `b: y\rc: x` | `b: true` | `{b: 'y', c: 'x'}` |
| `\ufeffy: 1`, `--- y` | key `"true"`, `true` | key `"y"`, `"y"` |
| merge keys | merged | merged |
| `%YAML 1.2` | refused | read |

So it refuses:
- every C0 control but tab and newline, DEL, NEL, the Unicode line and paragraph separators, and a byte-order mark;
- directives and document markers;
- anchors, aliases, tags, explicit keys (`?`) and merge keys;
- unquoted `y`, `n`, `yes`, `no`, `on` and `off`, in any case, as a key or a value;
- any unquoted number-like scalar that isn't a plain decimal (`0777`, `0o17`, `1:30`, `1_000`, dates, `1e3`, `+1`);
- `=` or `<<` as a value, which PyYAML refuses;
- a plain key PyYAML reads as a boolean, a number or null (`true`, `1`, `1.5`, `null`, `~`);
- an unclosed quote.

How the scan works:
- **It's a text scan,** since cap-deploy has no YAML library.
- **It tracks:**
  - single and double quotes, with their escapes;
  - flow nesting, where any `:` separates a key from its value, across lines too. That's stricter than either parser (both read
    `{a:y}` as the key `"a:y"`), and fails closed;
  - comments;
  - block scalars, whose text runs while lines are indented past the key's column, sequence entries included. A block scalar's
    own text isn't scanned, since both parsers read it as text.
- **It refuses some plain text:** `key: a &b` or `reason: 3 tasks flaky` is text to both parsers. Quote it. Anything it can't tell
  apart, it refuses. A file saved with Windows line endings (CRLF) is refused for its `\r`: convert it to `\n` first.
- **The verifier's eight bypasses of the first scan are each a test:**
  - a block scalar ended by the line's indent, not its key's;
  - explicit keys;
  - a flow colon right after a quote;
  - `\r`, NEL and the line separators;
  - a BOM;
  - document markers;
  - `=` and `<<` as values;
  - non-text keys.
- **Beyond the owner's list** (anchors, aliases, merge keys, tags, and `yes`/`on` keys), the number rule and the line-break and key
  rules follow from the same measurements. The cost is that dates must be quoted, so the kit's `accepted.yaml` examples now quote
  `accepted_on` (`docs/admin-playbook.md`, `.agents/skills/kit-admin/evals-adjust.md`). The gate reads it with `str()`, so a quoted
  date works the same.
- **The kit's own YAML passes:** dev's kit.yaml, the shipped prices, suites and profiles, and the bootstrap's rendered kit.yaml (the
  quickstart's heredoc).
- **10c adds a composer check** in its PyYAML loader, so both parsers see the same plain tree. **The bound (the plan keeper):** later
  hardening of this text scan covers only what reaches Terraform, anchors and aliases. Every other disagreement is 10c's. The
  verifier's round-2 LOWs are 10c's for that reason: `.inf` keys, which are a float to PyYAML and text to Terraform, and a flow
  key with no colon (`{true}`, `{1, 2}`).
- **Before 10b, and unchanged:** `--config`'s kit.yaml goes through bundle-vars' `yamldecode` before any scan. It's the admin's file,
  not a change set's.

**Tests:**
- `ops/tests/test_deploy_change.py`, 34 tests on the release of this tree:
  - a change shown and planned with its config, the module's console seeing the new file and nothing else changed, with no workspace
    write;
  - kit.yaml keys named, never values;
  - the mode refusals and `--config`;
  - the record rules, and a kit.yaml with no `kit_folder`;
  - another release, an older base and a moved applied digest;
  - 10 problems, each refused before any stage;
  - an alias bomb, and an applied kit.yaml that isn't plain, both refused with no console call;
  - a comment-only `accepted.yaml` passing with no console call for it;
  - a required delete;
  - shadowing a release task, and an upgrade drafted on the installed release;
  - the copy: read from the copy, a link kept and refused, a linked `files/`, a linked folder, a missing folder, a fifo, both bounds;
  - the real `terraform console` parse, which shows `n` as `"false"` and carries U+E0001 through base64.
- `ops/tests/test_changes.py` gains 49:
  - one document per construct;
  - the verifier's bypasses;
  - clean documents (block scalars inside sequences, comments, multi-line quotes and escapes, quoted non-text keys, flow keys after
    quotes);
  - the kit's own YAML;
  - every YAML input held to the rule.
- The `tools` fixture moved from `test_deploy.py` to `conftest.py`, so both deploy test files share it.
- 840 ops tests pass.

**Mutants: 48 of 48 killed.**
- **First round, 33 of 33 killed:**
  - `--change` allowed with bootstrap, or without `--config`;
  - the record's status or environment unchecked;
  - the volume read instead of the copy, links copied as files, either bound dropped, other file types skipped;
  - no release paths, the change's own release as the target, the run's release as the applied one;
  - problems not refused, the config not replaced, the values not read again;
  - an unparsable file unnamed, the immutables, the inputs or `eval_suite` unchecked;
  - the diff without kit.yaml's keys, and no `change` step;
  - in the scan: anchors, tags, merge keys, directives, booleans or numbers allowed; block scalars, comments or quotes not tracked;
    double-quote escapes ignored; an unclosed quote allowed; the inputs not held to the rule.
- **After the verifier's fixes, 14 more:**
  - the parse before the scan, or the applied kit.yaml unscanned;
  - comment-only files parsed, no base64, no `kit_folder` unnamed;
  - bad characters, document markers or explicit keys allowed;
  - a block scalar ended by the line's indent;
  - no colon in flow, or flow nesting untracked;
  - non-text keys, or `=` and `<<` as values, allowed;
  - a linked `files/` allowed;
- **After its second check, 1 more:** the empty-file test stripping Unicode spaces.

**Not proved in a workspace:** a plan-mode run with `--change` against a real install. It reads only, and is 10d's first proof on
harness-sandbox-test, whose finished install is release `d7e7361`.

## PR-10c: the binding plain-YAML check, the suite rule on checkout installs, and the wheel overlay (2026-11-28; the owner's go)
**Claim:** where PyYAML reads an overlaid file, it refuses YAML that Terraform's `yamldecode` (the parser cap-deploy checked the
change set with) reads differently. Every install, checkout or release, runs only a suite in the two allowed places. A change set's
inputs ship in the eval wheel only at input paths, so a release plus its inputs builds the wheel a checkout with them committed
builds.

**Step 1, the owner's required test (`d0944ec`):** the kit.yaml the bootstrap renders, the quickstart heredoc's own output with
realistic values and the notebook's render with and without a trace table, passes `check_plain_yaml`. So a fresh install's kit.yaml
can't refuse every `--change` plan.

**A, `evals/harbor/cap_harbor/plain_yaml.py` `problems(text)`, the binding check:**
- **Bad characters first:** the same ones as the scan.
- **Then PyYAML's parse events,** stopping at the first alias, anchor, explicit tag, directive or explicit document marker, or a
  second document. So an alias never reaches `compose()`: the alias bomb is refused at its first anchor, well inside a 0.5 s budget.
- **Then the composed nodes:**
  - a merge key, quoted or escaped too (`"<<"`, `'<<'`, `"\x3c<"`). The verifier found Terraform merges a quoted one over the keys
    before it, while PyYAML keeps it as text. So a suite could show cap-deploy a harmless task list and give Harbor a remote task
    and registry. **Reproduced** with Terraform v1.17.1, the kit's pin, in an empty folder: `k: 1` then `"<<": {x: 1}`, read by
    `terraform console` as `jsonencode(yamldecode(file("f.yaml")))`, gives `{"k":1,"x":1}`, a merge. PyYAML 6.0.3's `safe_load`
    gives `{'k': 1, '<<': {'x': 1}}`. `'<<'` and `"\x3c<"` read the same way;
  - a key that isn't a text scalar to PyYAML (`true`, `1`, `.inf`, `{true}`, a complex key);
  - an unquoted scalar Terraform reads differently: the YAML 1.1 booleans, any number-like or number-resolved scalar that isn't a
    plain decimal (`0777`, `0o17`, `1:30`, `1_000`, `1e3`, `+1`, dates, `.inf`, `.NaN`);
  - `=` or `<<` as a value;
  - text it can't check: nesting deep enough for a `RecursionError`, or an escape PyYAML can't decode. Both are refusals, never a
    traceback.
- **Where it runs:**
  - `harbor_job.py` on `--suite`, through `suite_problem`;
  - `gate.py`'s `load_profile` (the design's "and its profile": `harbor_job.py` calls it before any trial), and `load_accepted` (the
    baseline, so the verdict) and `load_prices` ($ per pass, so the pick), the owner's addition. Each refuses like the gate's other
    malformed-file refusals.
- **In step with cap-deploy's scan:** `evals/harbor/tests/fixtures/plain-yaml-cases.json` is read by both test suites.
  - `both_refuse` (51 cases, the quoted merge keys and the alias bomb last): each check refuses each, and the bomb within the
    file's `budget_seconds` (0.5), timed in both test suites (the owner's addition);
  - `both_pass`: neither does;
  - `binding_refuses`: only this check must refuse. These are the scan's bound: `.inf` keys and values, `{true}`, `{1, 2}`.

  Cases only the fail-closed scan refuses, such as `{a:y}` (text to both parsers), stay in the ops tests.
- **The scan, for the quoted merge key** (`changes.check_plain_yaml`): it refuses a quoted key holding `<<` or any escape. That's
  within the bound, since it changes what Terraform reads. So cap-deploy refuses the change before an approver sees Terraform's
  merged reading.
- **The fixtures' dates are quoted:** `evals/harbor/tests/test_gate_baselines.py` wrote `accepted_on` unquoted, which is now
  refused. One test that expected PyYAML's date object now expects the quoted text, which the gate reads with `str()` the same way.

**B, `harbor_job.py` `suite_problem`, on every install:**
- `--suite` must be the shortest relative path from `evals/harbor` to a release suite (`suites/`, `../kit-tests/suites/`) or an
  own-work `envs/<env>/suites/<name>.yaml`. Never a profile, `accepted.yaml` or `prices.yaml`. No scheme, absolute path or
  backslash.
- The file must be under the kit, with no link on its way, and plain YAML. `main()` refuses before anything is created.
- **The accepted departure:** there's no `--env`. Another environment's suite isn't an escalation, and the gate's slot is keyed by
  suite path. cap-deploy's `check_eval_suite` binds the environment.

**C, the wheel overlay:**
- **`build_wheel.py`, release mode:** an `INPUTS` file (MANIFEST's format) beside MANIFEST adds its files under the wheel's roots.
  - It must be a regular file, listing one environment's `config/<env>/`, with all four inputs.
  - Every listed path must be at an input path: `input_root`, a standard-library copy of `changes.root_of`, kept equal by an ops test
    over a corpus of this tree's paths and every allowed and refused shape, for two environments.
  - No listed path may be a MANIFEST path.
  - Each file is hash-checked like a release file.
  - Files merge in path order, so a release plus its inputs builds byte for byte the wheel of a checkout with them committed. That's
    #166's property, and the accepted departure: the version stays the content hash, not `+<anchor12>.<tree12>`.
  - kit.yaml stays out, as ever. A checkout ignores INPUTS: there the inputs are committed. A commit that tracks a root `INPUTS` is
    refused by the release writer, as `MANIFEST` and `COMMIT` are.
- **cap-deploy (`planned_change`):** once every check passes, it writes the overlay's non-config files and INPUTS (`changes.manifest`
  of the whole new tree) into the release folder, refusing any path the release already has, and a release that carries an INPUTS of
  its own before anything is written. The evals stage's wheel then ships
  them. The `change` step's `in_wheel` lists every input the wheel ships (it replaces 10b's `not_planned`).

**Files:**
- touched: `cap_harbor/plain_yaml.py` (new), `harbor_job.py`, `gate.py`, `build_wheel.py`, their tests, `ops/cap_kit_ops/deploy.py`,
  ops tests and ops-tests' trigger;
- not touched: `databricks_sandbox.py`, `test_provider.py`, `evals/kit-tests/`, `test_cap_kit_pins.py` (agy's open work).

**Tests:**
- **evals:** 882 pass locally; CI runs 942, including `test_from_session_verifier.py`, which needs GNU `sha256sum`.
  - `test_plain_yaml.py`, 98 new: every shared case, the alias bomb's budget, what each refusal names, the kit's own YAML, each gate
    reader refusing and still reading plain YAML, the release and own-work suites running, and 11 suites refused plus a link and a
    YAML refusal;
  - `test_build_wheel.py`, 12 new (a tracked root INPUTS too): the release-plus-inputs wheel equal to the checkout's, byte for byte; 8 refused inputs (the owner's
    `cap_harbor/x.py` and `sitecustomize.py`, a release file, a second environment and others); an incomplete, changed or linked
    input or INPUTS; a checkout ignoring INPUTS;
  - `test_harbor_job_arms.py`, 3 new: `main()` refusing a bad `--suite` before the workspace.
- **ops** (844 pass):
  - the bootstrap's renders;
  - the shared cases against the scan;
  - `input_root` equal to `root_of`;
  - the evals stage's wheel built in the release folder at plan time, shipping the change's suite, task and skill, with INPUTS equal
    to the new tree's manifest.

**Mutants: 36 of 36 killed.** In the first round a 32nd survived, because it dropped a branch that every case already refuses: a plain `true`, `null`
or number key resolves to a non-text tag anyway. That branch only added a false refusal of mixed-case text such as `tRuE:`, so it
was removed, not tested. The 31:
- in `plain_yaml`: anchors, tags, explicit document starts or ends, bad characters, complex keys or non-text key tags passing;
  booleans, numbers or number-resolved scalars passing; `=`/`<<` values passing; keys' own text unchecked;
- in `harbor_job`: the suite's scheme, plainness, roots, links or YAML unchecked, or `main()` skipping the rule;
- in `gate`: each of the three loaders unchecked;
- in `build_wheel`: inputs outside the roots, over release files, from several environments or incomplete; a linked INPUTS; inputs
  not shipped or out of order; the roots' copy loosened;
- in cap-deploy: the overlay or INPUTS not written;
- **after the verifier's HIGH, 5 more:** quoted merge keys passing the binding check or the scan, the scan's escaped keys passing,
  deep nesting escaping as a traceback, and a tracked root INPUTS released.

**The bundles plan expected on merge** (the owner's slot, matched line by line in the merge request): core 0/0/0 (21), admin 0/0/0
(2), telemetry 0/0/0 (8), evals 0 add / 6 change / 0 delete. The six are `cap_evals_on_change`, the three harbor Jobs and
`cap_record_trials` and `cap_session_review`, each for the new wheel; the harbor Jobs also get `--kit-commit`. The PR's own plan run
`46099280418` showed exactly that. Terraform isn't triggered: no path in the diff is in its filters.

**Dev's wheel:** it gains three tracked files, `cap_harbor/plain_yaml.py`, `tests/test_plain_yaml.py` and the case file. No file comes
from INPUTS, which a checkout ignores.


**Merged and deployed (#250, `ef4aa3a`, 2026-11-28 03:38Z, in the owner's slot after #249's deploy):** bundles run `46103808859`
succeeded at 03:40:47Z. It planned evals 0/6/0 (the six Jobs' new wheel), and every bundle re-planned 0/0/0. Terraform wasn't
triggered. M6's live runs then used this wheel.

## PR-10d: the applied inputs, version 0, and the drafts' path (2026-11-28; the owner's go on three departures and two additions)
**Claim:** cap-deploy reads an environment's applied inputs from where apply mode (PR-2b) will write them, as strictly as it reads a
release. Until then the bootstrap's `--config` folder is version 0, with no migration run. A change set is planned only from the
drafts volume, under its own id. The notebook makes the two volumes, and names them in what a removal leaves.

**The departures, accepted by the owner:**
1. **No materialized version 0.** Version 0 is the `--config` folder (`releases/config/<env>/`) while the install record has no
   `inputs_digest`, so 4a's finished install "migrates" with no write. A migration run would be a write mode on a finished install of
   an older release, which is PR-2b's. **For PR-2b:** a change's base digest is computed from that folder at plan time, so apply mode
   must refuse a version-0 base whose folder changed since the approval.
2. **One immutable folder per digest:** `/Volumes/<catalog>/cap_ops/inputs/<env>/<digest>/`, the files plus INPUTS, with the record's
   `inputs_digest` as the pointer. An apply writes a new folder, then moves the pointer, so a failed write never half-replaces the
   applied tree, and history stays. PR-2b's first successful apply writes the first one.
3. **The drafts' path:** `--change` must be exactly `/Volumes/<catalog>/cap_ops/changes/<id>`, the folder named by its
   `change.json` id. Nothing outside the drafts volume is planned, and the folder and the change can't disagree.

**cap-deploy (`ops/cap_kit_ops/deploy.py`):**
- `read_record` accepts an optional `inputs_digest`, a lowercase hex SHA-256; anything else is refused. No mode writes it yet.
- `applied_inputs(record, env, catalog, config)`:
  - with a digest, the folder is read as `--verify-release` reads a release (the owner's addition):
    - its INPUTS is a regular file whose SHA-256 is the digest the folder is named by and the record holds;
    - every INPUTS line is checked by `build_wheel.read_manifest`;
    - every listed file is at an input path (`changes.root_of`), regular, inside the folder and matching its SHA-256
      (`build_wheel.checked_file`);
    - no link anywhere (a linked folder is listed by `os.walk`, never followed, even one pointing inside the folder), nothing
      unlisted, and no folder that no listed file is in;
    - **a folder the walk can't list is refused, not skipped,** as `verify_release` does (the verifier, #252: a folder at mode 0311
      hid an unlisted file);
    - only a task's own scripts may be executable;
    - the tree as read gives the record's digest, end to end;
    - the four config inputs are there;
  - without a digest, it's version 0, as in 10b.
- **`planned_change`** refuses a `--change` outside the drafts or misnamed, before the copy, and checks the change's id after
  loading. It plans against `applied_inputs`. A kit.yaml with no catalog is a named refusal.

**The bootstrap notebook (`ops/bootstrap.py`):**
- prepare makes the three `cap_ops` volumes (`KIT_VOLUMES`), all the admin's own:
  - `releases`, as before;
  - `inputs` and `changes`, each a row of its own. check says TODO for one that doesn't exist and grants nothing on it.
- cap-ci gets `READ_VOLUME` on `releases` and `changes`, and `READ_VOLUME` and `WRITE_VOLUME` on `inputs` (apply mode's write), each
  read back.
- `cap_deploys_record` accepts an `inputs_digest` of the same form, so reopen keeps one.
- **The volumes are named, by a test built from `KIT_VOLUMES` as exact phrases** (the owner's addition), so a volume added, dropped or
  renamed fails it:
  - `REMOVAL_LEAVES` ("cap_ops with its volumes releases, inputs and changes"), which remove shows after a removal (its dry run can't
    list them: `cap_ops` isn't cap-deploy's);
  - the kit-admin skill's removal line (`install.md`);
  - the README's prepare step.

  ops-tests now also triggers on those two files.
- The notebook's own header says prepare makes the three volumes and what cap-ci gets on each.

**Limits:**
- **An install from before 10d** shows TODO for the two volumes in check, and those rows stop install and reopen until prepare runs
  again. That's acceptable: a new release has to be stored by prepare first anyway, and prepare makes them.
- Only `--change` reads the applied inputs. Plan mode without it, bootstrap and remove still use `--config`, which is the applied
  tree until PR-2b writes the first digest folder. PR-2b moves every mode to `applied_inputs`.
- Who writes drafts is the admin, for now: the app SP's write waits for the command center's drafting (PR-5, PR-15).

**Tests (880 ops tests pass; 36 new):**
- `test_deploy_change.py`, 28:
  - the drafts' path and the id;
  - a change planned against an applied folder, which then needs a rebase against version 0;
  - 12 ways the folder is refused, each on its own: no folder, INPUTS a link, INPUTS changed, a listed file missing, changed, a link
    out, or a link inside, an extra file, a linked folder, an unlisted link, a path outside the input roots, a config input missing;
  - 5 more after the verifier (#252): an unreadable top folder, an unreadable subfolder, an empty folder, a folder link pointing
    inside, and an executable config file. Plus a kit.yaml with no catalog, and INPUTS and a file swapped between INPUTS' hash and
    its read (the verifier: that's testable, so the digest re-check isn't equivalent after all);
  - the folder read back, and version 0;
  - 5 bad record digests;
  - cap-deploy's volume names equal the notebook's.
- `test_bootstrap.py`, 8:
  - prepare making all three volumes;
  - check's TODO rows on an install that has only `releases`, and, on a prepared install with the two new volumes taken away, no
    grant and no stop;
  - every volume named in `REMOVAL_LEAVES`;
  - `cap_deploys_record` taking a digest.
  - The fake's volume API now tracks each volume. Both of its permissions calls (the grants `grant()` reads and the effective
    privileges) refuse a volume that isn't there, as the Unity Catalog API answers a missing securable.

**Mutants: 23 of 23 killed.**
- **cap-deploy:**
  - the record's digest unchecked, or always version 0;
  - a missing folder unnamed, a linked INPUTS, INPUTS' digest unchecked;
  - any path allowed, links walked past, unlisted files allowed, the config inputs not required;
  - any `--change` path, or a misnamed change, allowed;
  - the applied tree ignored.
- **The notebook:**
  - no inputs volume, or no write on it;
  - grants made on missing volumes. This first survived: the check test stopped before the grant step, and the fake granted on a
    volume that didn't exist. Both were fixed.
  - the record's digest unchecked or not allowed;
  - a volume left out of what removal leaves.
- **After the verifier and the plan keeper (#252), 5 more:** unreadable folders skipped, folders nothing is listed in allowed, any
  file executable, no catalog named, and the tree's digest unchecked (killed by the swap test).

**Not proved in a workspace yet:** prepare's two volumes and a plan-mode `--change` on harness-sandbox-test. That's this PR's proof,
asked of Austin.

## PR-2b-1a: the approval checks and the approvers account group (2026-11-28; the owner's go on PR-2b's design)
**Claim:** the read side of PR-2b's approvals is in place, and deploys nothing:
- cap-deploy's checks of an approval, as pure functions over what cap-ci reads;
- the bootstrap's approvers account group, with the admin as its first member.

The table they read is 2b-1b's (Terraform), split off by the owner because it deploys to dev. Nothing applies a change yet:
apply mode is 2b-3.

**A design change, found while building:**
- The design said a workspace group `cap-approvers-<env>`. The bootstrap's `client.groups` is the workspace SCIM API
  (`/api/2.0/preview/scim/v2/Groups`, databricks-sdk 0.168.0 `service/iam.py:3609`), which makes a workspace-local group.
- Unity Catalog grants nothing to those: docs.databricks.com, "Groups": "cannot be … granted access to Unity Catalog data";
  "Principal": "cannot be … granted privileges to securable objects in the Unity Catalog".
- So the table's grants would have failed. S-D never granted its scratch group anything, so it didn't see this.

The owner chose an account group with an adopt path. Austin's answer, relayed by the owner on 2026-11-28, was "Yes, allow it": a
narrow exception to "the account layer is plan/validate only", for this one group, made by the bootstrap. How the group works:
- **Its name** is `cap-approvers-<workspace_id>-<env>`, since account group names are account-wide.
- **It's created** through the workspace's proxy to the account SCIM API, `POST /api/2.0/account/scim/v2/Groups`. Manage groups,
  "Manage groups using the API", says workspace admins may call it, and that the admin who creates a group gets Manage on it.
- **It's not assigned to the workspace,** so it opens no workspace access.
- **Its members are managed** by its creator, holders of Manage on it, and account admins.
- **Approval is single-person:** gap 83. Austin: "Single-person now".
- **What approvals gate:** cap-deploy's own apply path. A workspace admin can still mint cap-ci a secret, as the bootstrap does for
  cap-trial, and deploy outside it, or edit `identities.json` or the install record. Admins are trusted by construction (the
  verifier's correction of "tighter than any workspace admin").

**The approval checks (`ops/cap_kit_ops/approvals.py`):**
- **`table_problems`:**
  - Unity Catalog's table ID, and the Delta log's `io.unitycatalog.tableId`, match the pinned ID;
  - appendOnly and enableRowTracking are `true`, `delta.autoOptimize.autoCompact` is `false`, and `delta.rowTrackingSuspended` is
    absent. autoCompact is off by the owner's decision, and the verifier corrected the reason. Auto compaction's OPTIMIZE has names
    already allowed. Off means fewer rewrites, so fewer removed files and an idle VACUUM, and no OPTIMIZE after each approval as
    background compaction reaches warehouse INSERTs. It costs nothing on a table of a few rows. 2b-1b's Terraform sets it in the
    creating commit. A session setting can force compaction on classic compute, but its OPTIMIZE still has allowed names;
  - `logRetentionDuration` is at least 3650 days, in the forms Delta writes (days, hours, weeks). Anything else is refused, naming the
    property.
- **`history_problems`:**
  - every version from 0 is present, so a history that starts later names `logRetentionDuration`;
  - version 0 is the creation, whatever its operation, and names the pinned table when its properties say;
  - every later commit is an append (`WRITE`, mode `Append`) or seen maintenance, keyed on the operation and its exact parameter
    names, never on who ran it (below);
  - anything else is refused, naming the version, the operation, its parameter names and its author.
- **`approval`:** the table's rows for the change and environment, newest commit first. The first row counts if:
  - all seven bound values match;
  - its `_metadata.row_commit_version` names an allowed `WRITE` in the history;
  - that commit's `userId` resolves under SCIM Users, so a service principal is refused, cap-ci included;
  - the SCIM user's `userName` equals history's (exact, so it fails closed);
  - the user isn't deactivated, and is a direct `Users/` member of the group (a nested group or a service principal member doesn't
    count);
  - the commit is no older than 24 h and no more than 5 min in the future. A time without a zone is unreadable, never assumed UTC.

  Otherwise every candidate's reasons are returned.
- **cap-ci's reads:**
  - `sql`: the Statement API through `api_client.do`, with named parameters, every chunk read, and a failure raised with its state
    only;
  - `read_table`: UC `tables/get` for the table ID, then DESCRIBE DETAIL and DESCRIBE HISTORY. The catalog must be plain, and is
    backticked;
  - `read_rows`: as of the history's last version (`VERSION AS OF`), with the change ID and environment as parameters, never in the
    text;
  - `read_user`: SCIM `Users/{id}`, None on NotFound or a non-numeric ID;
  - `read_members`: `GET /api/2.0/account/scim/v2/Groups/{id}`, by the recorded ID only.
- **`check`** composes them:
  - it stops at the table before reading any rows;
  - it re-reads the table ID after the rows, so a table renamed into place between the reads is refused (the verifier);
  - it reads the group only when there are rows.

  2b-3 wires this one in; there's no second composer (the plan keeper's condition).

**The maintenance list, from dev's real history** (2026-11-28). The source is DESCRIBE HISTORY of `cap_evals.harbor_gate_results`,
`harbor_integrity` and `harbor_trials`, read as cap-ci through the Statement API on the cap-evals warehouse.
`ops/tests/fixtures/approvals-history.json` keeps one commit of each shape, anonymized.

| Operation (parameter names) | Seen | Run by | On the approvals table |
|---|---|---|---|
| `WRITE` (clusterBy, clusteringOnWriteStatus, mode Append, partitionBy, statsOnLoad) | 321 | the writer (cap-eval's Jobs) | allowed: an approval |
| `OPTIMIZE` (auto true, batchId, clusterBy, predicate, zOrderBy) | 11 | the writer, in the writer's Job: auto compaction | allowed |
| `COMPUTE STATS` (buildFromFooter, incremental, predicate) | 1 | predictive optimization's own principal, Job "Predictive Optimization Job-…" | allowed |
| `SET TBLPROPERTIES` of `delta.workloadBasedColumns.deltaFileStatistics` alone | 1 | predictive optimization, 4 s before its statistics | allowed |
| `SET TBLPROPERTIES` of `delta.appendOnly` | 6 | cap-ci (the provider's updates) | refused |
| `ADD COLUMNS`, `CHANGE COLUMN` | 23 | cap-ci (the provider's updates) | refused: a schema change is a new `_vN` |
| `CREATE OR REPLACE TABLE` | 3 (each version 0) | cap-ci (the provider's create) | version 0 only |
| `WRITE` (mode Append, partitionBy, statsOnLoad): a warehouse `INSERT` | 2 | the admin, on harness-sandbox-test's spike | allowed: an approval |
| `OPTIMIZE` (auto false, batchId, clusterBy, predicate, zOrderBy): a manual one | 1 | the admin, on the spike | allowed (the same names) |
| `VACUUM START` (defaultRetentionMillis, retentionCheckEnabled), `VACUUM END` (status) | 1 each | the admin, on the spike | allowed |

- **Not seen, so refused until a release adds it:**
  - predictive optimization's own OPTIMIZE and VACUUM, if their parameter names differ from the ones above, and its clustering
    (`CLUSTER BY`). With auto compaction off, its OPTIMIZE is the likeliest next maintenance commit. Dev's tables show
    `clusterByAuto: true`, and no such commit yet;
  - a VACUUM with `RETAIN`, which adds `specifiedRetentionMillis`.

  A refusal fails closed, naming the commit.
- **VACUUM can't move an approval:** it deletes only data files the latest version doesn't use, after the retention. It never rewrites
  a row or touches the log, and the checks read the log and the version the history just named. The only VACUUM that could break that
  read (RETAIN below the retention, with the check off) carries `specifiedRetentionMillis`, which is refused (the verifier).
- **An OPTIMIZE, whether manual, auto or predictive optimization's, keeps each row's commit version** (proved on the spike, below:
  1, 2, 2 before and after). The author check reads the row's own commit, which must be a `WRITE`, never the OPTIMIZE's.
- **Commit times** came back as `2026-11-28T05:12:12.000Z`, with a zone.

**cap-ci's reads, run on dev (2026-11-28, `~/.cap-dev/scripts/api-ci.sh`, read only):**
- `GET /api/2.1/unity-catalog/tables/<catalog>.cap_evals.harbor_gate_results` gives `table_id`;
- DESCRIBE DETAIL's `properties` (a JSON string) holds the Delta properties, `io.unitycatalog.tableId` equal to that ID among them;
- DESCRIBE HISTORY reads as above;
- SCIM `Users/<id>`, and Groups with `$ref` member types, were read earlier (PR-2b's first step).

**The bootstrap notebook (`ops/bootstrap.py`):** prepare's identities step adds `approvers_group`, after cap-ci's rule sets.
- **The lookup:**
  - it finds the group by name through the proxy and keeps exact matches only, since SCIM's `eq` ignores case. A group whose name
    differs only in case is a FIX;
  - it reads the members by the group's ID, as cap-deploy will, never from the filtered list (the verifier: whether a list returns
    members is unproven).
- **Creating it:** when absent, it's created and `{name, id, made: created}` is recorded in `identities.json` before going on. A
  create that returns no ID is a FIX.
- **A found group:**
  - it's ALREADY when the record names its ID, and that row names any other managers from its rule set;
  - a different ID, a recorded group that's gone, or two of the name are each a FIX row, never a stop (the verifier). So remove,
    which doesn't need the group, still runs, and install and reopen wait for it (`not_ready`). The same goes for an unexpected
    answer from the proxy, shown by its class only.
- **Adoption, only by the ID typed into adopt:**
  - it needs the admin's `roles/group.manager` in the group's rule set;
  - **it's refused when the group has members or managers besides the admin** (the verifier). The name is predictable, so anyone
    who can create account groups could make it first and keep a say in who approves;
  - the FIX row asks an account admin to make it empty, with Manage for the admin only;
  - a group the record doesn't name says it may be someone else's, or one a lost answer left behind.
- **The first member:** the admin is added as a direct member by PATCH and read back, but only to a group with no direct user member.
  - Once the group has a person in it, who approves is its managers' choice. Another admin's prepare never joins it, a removal
    stands, and the row is INFO (members counted, and whether you're one), so it never blocks install or reopen (the plan keeper).
  - A nested group or a service principal member doesn't count as a person.
  - A refused change is a FIX row. A member who doesn't show after the add stops the run.
- **A refused create through the proxy** is a FIX row asking an account admin to make the group, empty, with Manage for the admin
  only. **A refused read** is a FIX row saying change sets need the proxy readable, since adopting and cap-deploy's apply read it too,
  and an account admin decides whether workspace admins may use it. Install waits for either. Adding the admin turns any other API
  error into a FIX by its class, as the lookup does.
- **Check mode** shows TODO and never creates, adopts or adds.
- **The words:** the adopt widget's label names the group. `REMOVAL_LEAVES`, the kit-admin skill's removal line, the README's prepare
  step and the notebook's header name it too.

**Docs:**
- gap 83 in `docs/gaps.md` and the plan's register;
- a prerequisites row: workspace admins may create account groups, or an account admin makes the group (empty, with Manage for the
  admin). Install waits for it, even in 2b-1a, where nothing uses it yet.

**Tests:**
- **`test_approvals.py`, 106:**
  - retention's forms;
  - 14 table refusals (autoCompact missing, `true` or `auto` among them);
  - dev's real shapes passing;
  - dev's three provider updates and 22 other operations refused after a creation;
  - gaps, a late start, another table's creation;
  - seven bound fields;
  - 11 author, membership and time refusals, and the window's edges;
  - a service principal author even as a member;
  - four rows whose commit can't name an author;
  - newest-first;
  - the readers against a fake API (chunks, failures, cancel, plain catalogs, NotFound, the proxy path);
  - `check` end to end;
  - after the verifier: a time without a zone, a row whose commit is an Overwrite, and a table swapped in between the reads;
  - after the spike: its three new shapes passing (a warehouse INSERT's WRITE, VACUUM START, VACUUM END; its manual OPTIMIZE has the
    names already listed), and VACUUM with RETAIN, without its default retention, or with an extra key refused.
- **`test_bootstrap.py`, 26 new:**
  - the group made with the admin in it, through the proxy only;
  - check's TODO rows;
  - the FIX when the account bars the create;
  - adoption only by typed ID, FIX without Manage, and never with other members or managers;
  - adopting one with only the admin in it;
  - check never adopting;
  - four record and account disagreements, a case variant included, each a FIX;
  - an unexpected answer by class only;
  - a create with no ID;
  - install waiting on a group FIX while remove doesn't;
  - refused reads and member changes, by their words;
  - a member who doesn't show;
  - the removal line;
  - check's TODO for a missing membership;
  - another admin's prepare never joining;
  - a nested group or SP not counting as a person;
  - the other managers shown;
  - after the verifier's second pass: a rule set that can't be read during adoption, and an unexpected answer to the add, by
    class only.
- **The fake:** it answers the account-SCIM proxy as SCIM does:
  - a case-insensitive `eq`;
  - a list read with only the attributes asked for;
  - a manager rule for each group a workspace admin creates.

**Mutants: 75 of 75 killed.**
- **`approvals.py`, 42:**
  - each check removed or loosened;
  - the bounds moved;
  - the envelope unbound;
  - the order flipped;
  - each reader's guard removed;
  - chunks unread;
  - the table check not stopping first;
  - parameters inlined;
  - after the verifier: a time without a zone taken as UTC, any WRITE accepted as an author's commit, rows read at the latest
    version, and the table ID not re-read;
  - after the spike: VACUUM START or END dropped from the list;
  - autoCompact unchecked.

  One survived at first: the clock-skew edge test computed its edge from the constant it tested. It now uses the stated 5 min.
- **The group step, 33** (two added after the verifier's second pass: the add's other errors, and an unreadable rule set at
  adoption):
  - the workspace-local endpoint;
  - the name without the workspace ID, and case-insensitive matches;
  - each FIX;
  - typed-ID adoption, the Manage check, and the other-members and other-managers guards, each alone;
  - check-mode writes;
  - a refused create or read, told apart from other errors;
  - the record written after the create;
  - members read from the list;
  - the first-member rule, three ways;
  - the add's read-back;
  - the manager role;
  - the step not called;
  - the removal line.

  Survivors on the way, each fixed:
  - mutant texts that matched more than one place;
  - check mode adding the admin (no test until the check-mode membership test);
  - members read from the list (the fake listed members a real list read wouldn't);
  - a refused read caught by the general handler (its test now checks the words).

**Proved on dev and harness-sandbox-test (2026-11-28; Austin's go: "Group proof, VACUUM spike", and "Yes, that name" for dev's
group).** Helpers: `~/.cap-dev/tmp/m17/pr2b1/hst-proof.sh` and `dev-approvers-group.sh`, not kit code.
- **Dev's group:**
  - Austin created `cap-approvers-7474652437380126-dev` (id 85593676422242) with the script, as himself.
  - cap-ci, a service principal and workspace admin, then read it through `api-ci.sh` with
    `GET /api/2.0/account/scim/v2/Groups/85593676422242`.
  - `members` was present, with one member: `$ref` `Users/…`, value `3275534733162887`. **That's Austin's workspace SCIM Users ID:**
    the member value is the ID history's `userId` gives, which `is_direct_user` compares.
  - It stays for 2b-1b's grants.
- **The group proof** (`cap-approvers-7474655965767547-prod`, made and removed):
  - the proxy's `POST` made it (id `84500874956439`). Workspace SCIM's name filter didn't list it, so it isn't in the workspace,
    and 2b-1b's Terraform must grant it by name, not look it up;
  - `PATCH` added the admin, and `GET` by ID showed `$ref` `Users/…` with his ID;
  - **the filtered list:** the proxy's list found the group by name and returned only the asked attributes (`id`, `displayName`).
    `eq` with the name in upper case found it too, which confirms why prepare compares the name exactly;
  - the group's rule set held one `roles/group.manager`, for the creating admin (`users/…`), as `group_managers` reads it;
  - **a second create of the same name was refused:** "Group with name … already exists". Account group names are unique;
  - **a Unity Catalog grant by name works:** `SELECT` on a scratch table went to the group, which isn't in the workspace, and read
    back with `principal_id` `84500874956439`.
- **The VACUUM spike,** on a scratch table in `cap_scratch_m17` with the approvals table's three properties:
  - two `INSERT`s as the admin, the second of two rows;
  - row commit versions 1, 2, 2;
  - `OPTIMIZE`, which rewrote 2 files into 1;
  - `VACUUM`, which deleted 0 files and still wrote START and END;
  - row commit versions 1, 2, 2 again;
  - DESCRIBE HISTORY: the shapes in the table above, with times like `2026-11-28T08:00:19.000Z`;
  - every commit's `userId` was `3275534733162887`, the admin's, the same value as his member entry in the group. **History's
    `userId` equals the account group's member value,** the equality `is_direct_user` relies on, read directly.
- **Where each claim comes from:**
  - saved under `~/.cap-dev/tmp/m17/pr2b1/hst/` (`create.json`, `group.json`, `collide.err`, `history-vacuum-spike.json`,
    `versions-before.txt`, `versions-after.txt`) and `dev-group/ci-read.json`;
  - from the proof's printed output in the session, not saved: the rule set's one manager, the upper-case `eq` match, the grant's
    read-back with `principal_id`, workspace SCIM's count of 0, and the cleanup read-backs.
- **Cleanup, each read back:**
  - `cap_scratch_m17` dropped (absent from the catalog's schemas);
  - the probe file absent;
  - the proof group deleted (0 groups of that name).
- **Not run:**
  - cap-ci's own read on harness-sandbox-test: it needed the `changes` volume, which only 10d's prepare makes, and dev's read
    proves the same identity type and API;
  - the 10d proof, which waits for Austin's own go.

**Not proved in a workspace yet (2b-4):**
- `VERSION AS OF` together with `_metadata.row_commit_version` and named parameters on a warehouse;
- an approval surviving predictive optimization's own maintenance;
- the account-admin adopt path (FE has no account admin);
- 2b-1b's grants and catalog_users USE_CATALOG to the account group on dev's apply.

**Limits:**
- **Writes from outside Databricks SQL:** commitInfo's `userId` is the writer's, so an external engine writing the managed table, or
  direct storage access, could claim another author. Nothing grants `EXTERNAL_USE_SCHEMA` on `cap_obs`; 2b-3 may refuse an apply if
  anyone holds it (the verifier).
- **The rename window:** the table-ID re-read narrows a rename between the reads to a swap and a swap back. Only principals that can
  already deploy as cap-ci can rename there.

**For 2b-3 (the owner's answers, in the plan):**
- **The re-pin:** a recreated table is refused on the pin, and the admin re-pins it with a typed word in the notebook, in reopen's
  word pattern.
- **Older installs:** a table-only first apply, behind the notebook's word, may only create the table and its grants.
- **The group's ID** is a Job parameter that install and the notebook's `apply` set; cap-deploy still never reads `identities.json`.
- **The table's ID** is pinned in the install record, by bootstrap after its Terraform stage or by an older install's first apply.
- **To decide (the verifier):** what unblocks a history the check refuses, say predictive optimization's own VACUUM if its
  parameters differ from the spike's, or anyone's VACUUM with RETAIN, since the fix needs an approved apply. Also which release's
  `approvals.py` judges an approval: the tree release's runs at apply, and releases are trusted, anchor-checked code. Auto
  compaction is off, so predictive optimization's own OPTIMIZE is the likeliest unseen commit.

## PR-2b-1b: the approvals table and its grants (2026-11-28; Terraform, so it waits for the owner's slot after M6)
**Claim:** Terraform creates `cap_obs.change_approvals_v1` exactly as 2b-1a's checks require, grants it to the approvers account group
by name, and never changes it afterwards. Every install has the group before its first apply.

**Terraform (`infra/terraform/workspace/change_approvals.tf`):**
- **The table:** `databricks_sql_table.change_approvals`, managed Delta.
  - **Its four properties, all in the creating commit** (the owner: missing any one would refuse the table for good):
    - `delta.appendOnly = true`;
    - `delta.enableRowTracking = true`;
    - `delta.autoOptimize.autoCompact = false`;
    - `delta.logRetentionDuration = interval 3650 days`.

    The provider sets them in its one `CREATE OR REPLACE TABLE … TBLPROPERTIES (…)`; dev's version-0 commits carry theirs that way.
  - **Its columns:** `change_id`, `env`, `base_release`, `base_inputs`, `tree_release`, `tree_inputs` and `envelope_sha256` (all NOT
    NULL), plus `verdict_id` (null until PR-12) and `note`. The author is never a column.
  - **`lifecycle`:** `prevent_destroy` and `ignore_changes = all`.
    - Why: on dev, the provider's updates are ALTERs (ADD or CHANGE COLUMN, a re-set `SET TBLPROPERTIES`), which the history rule
      refuses for good.
    - So an edit to the block, a provider upgrade that diffs it, or a new kit.yaml `warehouse_id` plans nothing. A change is a new
      `_vN`, re-pinned.
    - The cost: plans don't show drift on it, and apply's own checks read the table instead.
- **The grants:**
  - the approvers group gets SELECT and MODIFY on the table, and USE_SCHEMA on `cap_obs` unless it's an obs reader;
  - it joins output `catalog_users`, so cap-deploy adds its USE_CATALOG (add-only, #203; quickstart step 4's block on a checkout
    install).
  - The group is named (`local.approvers_group = cap-approvers-<workspace_id>-<env>`), not looked up. A group not assigned to the
    workspace isn't in workspace SCIM (proved below), and a grant by name works (proved below).
- **`deploy.KEPT_IN_PLACE`** adds the table: remove mode never destroys it by address. Core's schema delete takes it with
  `--discard-history`.
- **The one way Terraform could still alter it** (the verifier, from the provider's source; suspected, not seen):
  - `ignore_changes` covers configured arguments only. The provider's CustomizeDiff plans its computed `effective_properties` when
    the server's value for a configured key differs from the state's.
  - Its Update then re-sets every configured property with `ALTER TABLE … SET TBLPROPERTIES`, a commit the history check refuses
    for good.
  - **What's known about the round-trip:** UC's `tables/get` returned `delta.appendOnly`, `delta.enableRowTracking` and
    `delta.logRetentionDuration` verbatim on the spike's table (printed only), and dev's eval tables plan clean on appendOnly.
    `delta.autoOptimize.autoCompact`'s round-trip is unproven.
  - **The rule:** never apply a plan that updates `databricks_sql_table.change_approvals`. Dev's post-apply re-plan must show
    nothing at that address; if it shows an update, stop every apply until it's fixed. The fix is `state rm` plus `import`, never an
    apply.
  - 2b-3's apply mode must refuse an envelope that updates it, as bootstrap's create-only check already does.
- **The guard (the owner):** `terraform-workspace.yml`'s step "Guard the approvals table (create-only)" runs on every PR plan and
  reads dflook's own plan JSON (`json_plan_path`), with no second init or show. It fails when any `resource_changes` entry for
  `databricks_sql_table.change_approvals` has actions other than `["create"]`, `["no-op"]` or `["read"]`, and prints only the
  address and its actions.
  - dflook applies only the plan the PR approved, so the guarded PR plan guards the apply.
  - `test_approvals.py` reads the filter out of the workflow file and runs jq on 11 known answers, so the two can't drift. An update,
    a delete, a replace either way and a forget fail; a create, a no-op, a read, other addresses and an empty plan pass.
  - jq 1.7 is on `cap-gh-runner`.
  - Mutants on the filter, 5 of 5 killed: the `not` dropped, another address, create refused, update allowed, a prefix match.
- **The residual: a create is still allowed** (the owner), and it's the case below. On state loss, import, never apply: the same
  rule as `harbor_trials` (`infra/terraform/workspace/README.md`, quickstart step 4).
- **A known hazard, failing closed as with the other tables kept in place:** a table that exists but isn't in state (say a remove
  whose Terraform stage ran and whose core stage didn't, then a reinstall) is created with `CREATE OR REPLACE`. That keeps its table
  ID (S-D P9) and empties it, and the history check then refuses it.

**Quickstart:**
- **Step 1** makes the group on checkout installs: the proxy's POST, then a PATCH adding you, the ID saved as `CAP_APPROVERS_ID`, a
  Done when line, the undo, and the account-admin path.
- **Step 10** takes the table out of state before the destroy, lists it with the tables Terraform protects, and deletes the group.
- **Step 1's block guards a failed create** (the verifier): the PATCH and the export run only with an ID. The text covers a permission
  error and "already exists".

**The prerequisites row** says the group must exist before Terraform's first apply, made by prepare or quickstart step 1.

**Tests:**
- **`tests/kit.tftest.hcl`** asserts the group's name, its place in `catalog_users`, the table's four properties and the grant's
  principal: 53 pass.
- **`test_bootstrap.py`, 2 new:**
  - the notebook's `APPROVERS` equals Terraform's `local.approvers_group`;
  - the creating block's properties satisfy `approvals.REQUIRED`, `LOG_RETENTION_DAYS` and `table_problems`, with `ignore_changes`
    and `prevent_destroy` in place.
- **`test_deploy.py`:** its test keeps `KEPT_IN_PLACE` equal to Terraform's `prevent_destroy` addresses.
- **Mutants on `change_approvals.tf`, 8 of 8 killed:**
  - each of the four properties dropped;
  - autoCompact on;
  - a 30-day retention;
  - `ignore_changes` or `prevent_destroy` dropped;
  - the group named without the workspace ID.

**The proofs this rests on (2026-11-28, Austin's go; commands from `~/.cap-dev/tmp/m17/pr2b1/`, local helpers, not kit code).** The
outputs are under `hst/` and `dev-group/`.

| Claim | Command | Result |
|---|---|---|
| The proxy creates an account group | `hst-proof.sh g-create`: `POST /api/2.0/account/scim/v2/Groups` (profile harness-sandbox-test) | `cap-approvers-7474655965767547-prod`, id 84500874956439 |
| It isn't in workspace SCIM | the same step: `GET /api/2.0/preview/scim/v2/Groups?filter=displayName eq "…"` | 0 results: Terraform can't look it up, so it names it (printed only) |
| A member reads back as `Users/` with the workspace user ID | `hst-proof.sh g-member`: `PATCH …/Groups/{id}`, then `GET …/Groups/{id}` | one member, `$ref` `Users/…`, value = the admin's ID |
| The list finds it, by exact or upper-case name | `GET …/Groups?filter=displayName eq "…"&attributes=id,displayName` | found, with only `id` and `displayName` (printed only) |
| The creator alone manages it | `GET /api/2.0/preview/accounts/access-control/rule-sets?name=accounts/<account>/groups/{id}/ruleSets/default` | one `roles/group.manager`, `users/…` (printed only) |
| Names are unique | `hst-proof.sh g-collide`: a second POST of the name | "Group with name … already exists" |
| A UC grant to it by name works | `hst-proof.sh v-table`, then `g-grant`: `PATCH /api/2.1/unity-catalog/permissions/table/<scratch>` | `SELECT` for the group, `principal_id` 84500874956439 (printed only) |
| History's `userId` equals the member value | `hst-proof.sh v-insert`, `v-maint`: DESCRIBE HISTORY on the scratch table | every commit's `userId` 3275534733162887, the member's value |
| cap-ci reads the proxy | `~/.cap-dev/scripts/api-ci.sh get /api/2.0/account/scim/v2/Groups/85593676422242` (dev) | dev's group: one member, `$ref` `Users/…`, value 3275534733162887 |
| Dev has its group | `! bash dev-approvers-group.sh` (Austin, as himself, "Yes, that name") | `cap-approvers-7474652437380126-dev`, id 85593676422242 |
| Cleanup | `hst-proof.sh cleanup` | the scratch schema, the probe and the proof group gone, each read back (printed only) |

The VACUUM and row-tracking results are 2b-1a's section, above.

**The merge (when the owner gives the slot):**
- **The precondition is met:** dev's group exists.
- **Before asking for the slot,** read the PR's own Terraform plan (terraform-workspace.yml on `cap-gh-runner`, which must be up). It
  must be exactly 3 creates:
  - the table;
  - `databricks_grant.change_approvals`;
  - `databricks_grant.approvers_obs[0]`.

  Beyond those, only the `catalog_users` output changes. If a merge's apply was pending when it ran, push to the PR to plan again (gap
  81); never re-run an old plan run.
- **After the apply:**
  - the add-only `USE_CATALOG` for the group, since dev applies through CI: quickstart step 4's block, run as cap-ci. If auto mode
    refuses the grant, it's a `!` script for Austin (AGENTS.md's pattern);
  - a 0-change re-plan;
  - AGENTS.md:
    - remove mode's "seven `prevent_destroy` addresses" becomes eight;
    - an in-force bullet carries 2b-1b's rules: `ignore_changes = all` stays on the table, and a schema change is a new `_vN`; every
      environment needs its group before its first apply (prepare, or step 1's block); a test keeps the group's name equal to
      Terraform's;
  - the plan's Status gets the merge.
- **The kit-admin skill's step 1 section** names the group block, so an agent-guided checkout install doesn't skip it (the plan
  keeper).

## PR-2b-2: the plan envelope, and the subset check (2026-11-28; the owner's go on PR-2b's design)
**Claim:** plan mode with `--change` prints what an approver signs about the plan, as its `envelope` step:
- every stage's changes by key and action, never a value;
- their hash, binding them to the release, the change's base and its tree.

The subset check that apply mode (2b-3) holds each stage's plan to is a pure function. Nothing here writes, and nothing calls the check
yet.

**`ops/cap_kit_ops/envelope.py`:**
- **The pairs:**
  - a bundle's changes (`deploy.bundle_plan`'s "<action> <key>") become (key, action), with a state-only delete kept apart as
    `delete:state_only`;
  - Terraform's become (address, action), without a no-op or a data source's `read`;
  - a bundle's `skip` was never a change.

  A plan can lose pairs (a create an earlier attempt applied plans as nothing), never gain one.
- **The hash:** SHA-256 of canonical JSON `{format, release, base, tree, stages}`, with sorted keys, no whitespace and ASCII, and
  each stage's pairs sorted and unique. The order of the stages, of their changes, or a repeat changes nothing. Every part (release,
  base, tree, a stage's pairs, which stages there are) changes it.
- **`envelope()`:** the step's fields `format`, `sha256`, `release`, `base`, `tree` and `stages`, each stage as sorted
  "<action> <key>" strings.
- **`verify()`:** a printed envelope read back from the plan run's log, as approve and apply mode will.
  - Its fields must be well formed: format 1 as an integer, SHA-256s, (release, inputs) pairs, lists of "<action> <key>". Its release
    must be its tree's, as plan mode plans a change on the release it moves to.
  - Its hash must be the hash of what it lists, so a log line can't claim one hash and list other changes.
  - It proves an envelope is consistent with itself, not where it came from. That's approve mode's read of the real Job run (2b-3).
- **`complete()`:** an envelope of every stage, read from its hashed stage names (`STAGES`, equal to `deploy.STAGES` by a test),
  never from a flag beside them (the owner's choice over hashing a flag).
- **`outside()`, the subset check:**
  - it returns each planned pair the envelope's stage doesn't hold, as "<action> <key>";
  - the same key with another action is outside, and a stage the envelope doesn't list holds nothing;
  - `[]` means inside.

**cap-deploy (`ops/cap_kit_ops/deploy.py`):**
- with `--change` (plan mode only), each stage records its pairs as it plans;
- once every stage asked for has planned, the run prints `envelope`. A plan of some stages prints one too, which `complete()` refuses;
- a failed stage stops the run before it, and a plan without `--change` prints none;
- `planned_change` returns the change, for its base and tree;
- **dependent stages:** a stage is planned against the state as it is at plan time, so at apply a stage after one that changed
  something it reads may plan more than its envelope. A likely case is Terraform's `data.databricks_app` after the admin stage
  changes the app.
  - That's outside, so the run stops before that stage writes; the earlier stages wrote only what was inside.
  - The same approval would meet the same pair again, so only a new plan and a new approval converge (the verifier).
  - The record is written last, so it's still the old one, and the new plan's base checks pass. The applied stages plan fewer
    pairs, and the dependent stage's pair lands in the new envelope.
  - The 24 h re-run is the recovery for a failed stage, not this.

**What a pair can't show** (the verifier):
- **Data source reads are never pairs.** That's safe while every data source is a side-effect-free lookup (today
  `databricks_app`, `databricks_group` and `databricks_service_principal`), and a test pins that list.
- **Pairs bind which objects change and how, not to what.** The values come from the approved release and tree, and from the state
  at apply.

**Tests:**
- **`test_envelope.py`, 36:**
  - pairs from both planners;
  - the canonical form and its order independence;
  - 7 ways the hash binds;
  - the step's fields;
  - the read-back;
  - 14 tampered envelopes refused (a boolean or float format, a release not its tree's, among them);
  - the subset check passing 4 ways and naming 7;
  - completeness from the hashed stages, with `STAGES` equal to deploy's;
  - the data sources pinned.
- **`test_deploy_change.py`, 4 new:**
  - a change plan's envelope of every stage, with a bundle update, a Terraform create and update (a key with a space), a no-op and a
    read left out, and an evals create and state-only delete. It verifies, and its hash is recomputable from what it lists;
  - a partial plan's envelope verifying but not complete;
  - no envelope without `--change`;
  - none after a failed stage.
- **The wheel:** its file list now includes `envelope.py`.

**Mutants: 17 of 17 killed:**
- in `envelope.py`, 13:
  - a state-only delete merged, reads kept, pairs unsorted;
  - the release or tree unbound, the hash or format unchecked;
  - the subset check by key only, a missing stage allowing anything;
  - after the reviews: completeness always true, a release not its tree's allowed, the format compared loosely, a short `STAGES`;
- in the hook, 4: no envelope, Terraform's or the bundles' pairs unrecorded, base and tree swapped.

**For 2b-3** (the plan keeper's and the verifier's notes):
- **approve mode:**
  - reads the `envelope` step from the cap-deploy Job run's own output, and refuses one that `verify` or `complete` refuses;
  - shows its pairs, with every delete or replace listed by key, and inserts its `sha256`;
  - says what the envelope doesn't cover: `catalog_access`'s add-only USE_CATALOG and the writes of the inputs and the record, which
    are bound only through the tree's digest;
- **apply mode:**
  - reads the same envelope back and checks it the same way;
  - checks that its hash is the approval row's `envelope_sha256`, and that its release, base and tree are the apply's own;
  - plans each stage and refuses any `outside` pair before that stage writes;
- **#255's rule:** refuse an envelope with anything but a create on `databricks_sql_table.change_approvals`.

## PR-2b-3a: cap-deploy's apply mode, approvals-table mode, and the table pin (2026-11-28; the owner's GO on 2b-3's mechanics)
**Claim:** cap-deploy applies an approved change set, every stage held to its approved envelope, then the inputs and the record,
last. An install from before 2b-1b gets its approvals table alone. Every install pins the table the approvals are read from. Nothing is
proved in a workspace yet: the notebook's modes that start these runs are 2b-3b's, and the proofs wait for Austin.

**The Job's arguments** (the owner's item 1; the notebook writes them in 2b-3b):
- `--change-id={{job.parameters.change}}` and `--plan-run={{job.parameters.plan_run}}` (empty by default, so no value);
- `--approvers-group <SCIM id>` as a literal in the task's argv;
- **the checks, before any path is built** (the owner):
  - the change id is change.json's own rule (`changes.CHANGE_ID`);
  - the run and the group are ASCII digits;
  - cap-deploy builds the drafts path itself;
- **the binding:**
  - `--approvers-group` is in `JOB_BOUND`, so a run-now can't swap it;
  - `job_run_check` covers every write mode, and compares the run's `change` and `plan_run` with the process's when the Job has
    them.

**Apply mode** (`--mode apply`, every stage, only as a run of the Job). Before any stage:
1. **The record:** a finished install of this environment that pins the approvals table. Without the pin, it points to the notebook's
   approvals-table. If the record already names this change on this release, the run does nothing (a re-run after success).
2. **The change:** checked as plan mode checks it, against the applied inputs.
3. **The plan run, checked before its envelope is read** (the owner):
   - this Job's run, TERMINATED SUCCESS, with job_parameters mode=plan and change=<id>, one task, its log not cut short;
   - its `start` step on this release in plan mode;
   - exactly one `envelope` step.
4. **The envelope:** `verify`, `complete`, `create_only_problems` (#255's rule), and its release, base and tree equal to this apply's.
   The run supplies only the pairs the approved hash binds.
5. **The approval** (`approvals.check`, as cap-ci): its row binds the change, the base, the tree and the envelope's hash, and is
   checked against the record's pinned table and the bound group. A failed read is refused by its class. It's read on the
   *installed* kit.yaml's warehouse, so a change never picks the warehouse its own approval is read on (the verifier).

Then the stages, as bootstrap runs them, with one difference: each plan must hold only what the envelope holds for that stage,
whatever the action (`envelope.outside`), or the run stops before that stage writes.
- An approved update, delete or replace is applied; it was signed.
- **Terraform's retry:** it allows creates, or a replace of what this run created (its own tainted object), at the first plan's
  creates. The final plan must be empty. An approved update the failed first apply left undone stops the stage, which fails closed:
  a re-run goes on.
- catalog_access adds the USE_CATALOG that's missing.
- **The admin app isn't checked here** (bootstrap's `app_ready`), by the plan keeper's call. A stopped app would fail every apply after
  admin's stage had written, with a fix text a finished install refuses, and it wouldn't catch an upgrade's stale code either.
- A stage that already applied plans less and goes on.
- If the record already names this change on this release, the run says so and does nothing: nothing is planned, checked or written
  again.

**The writes, in order:**
1. the stages;
2. the inputs (`write_inputs`), to `cap_ops/inputs/<env>/<digest>.partial-<run>/`, read back by `applied_inputs`' own rules (now
   `inputs_folder`), then renamed to `<digest>/`. A `<digest>/` that already reads back as this tree is reused; one that doesn't stops
   the run before the record, and so does a leftover partial;
3. the record, last (`applied_record`). It's read again first and must still be the one the run started from. It moves to the tree's
   release and commit, with `inputs_digest`, `applied_change` and `applied_at`.

**approvals-table mode** (the owner's answer 1; Job-only, `--approvers-group` bound, no `--stages`):
- **What it plans:** on a finished install with no pin, Terraform alone, with `-target` on exactly the approvals table,
  `databricks_grant.change_approvals` and `databricks_grant.approvers_obs`. The plan must hold only their creates, and nothing at any
  other address, even one a target pulls in.
- **Then:** it applies, re-plans to nothing, and gives the group `cap-approvers-<workspace_id>-<env>` its add-only USE_CATALOG.
- **The pin:** the table is read back. `table_problems` and `history_problems` must accept it, and only then is it pinned. The
  record's release stays the installed one, and the next change, approved, moves it.
- **Why `-target` here and nowhere else:** such an install's release has no approvals table, and only an apply can create one. The
  alternative is the reinstall the owner ruled out. It's an exception for this one migration.
- **On a pinned install,** it does nothing.

**The pin:**
- bootstrap pins the table's Unity Catalog ID after its Terraform stage (`pin_table`);
- a record that pins another table stops the run: a recreated table is re-pinned by a person, with the notebook's repin (2b-3b),
  never by a run;
- **the record's new optional fields:** `approvals_table_id` (a UC table ID), `applied_change` (a change id), `applied_at` (a time).
  read_record checks each.
- kit.yaml's top-level `warehouse_id` and `workspace_id` now come from `modules/bundle-vars` through `module_values`' console
  expression. The old-path fixture's console stdin changed only by those two keys; it was regenerated from this code, for the
  reviewers to see.

**Tests:**
- **`test_deploy_apply.py`, 54:**
  - the approved change applied (its approval asked with the right binding, the stage deployed, Terraform applied, the inputs read
    back, the record moved, the checks before any stage, the record last);
  - already applied;
  - 3 records that can't be applied;
  - no approval, and an approval that can't be read;
  - 14 plan runs that aren't the approved one (none reads the approval);
  - 4 envelopes that can't be applied, and another base or tree;
  - a bundle's or Terraform's plan beyond the envelope (nothing written);
  - an approved update and delete applied;
  - a stage that already applied;
  - inputs reused, and a digest folder holding something else (no record written);
  - a record changed during the apply;
  - 3 missing and 5 malformed parameters;
  - a Job spec with another group;
  - run parameters that aren't the process's;
  - not a Job run;
  - a path beside an id, and a plan run outside apply;
  - every stage required;
  - **approvals-table:** the targets, the pin, the release left, the group's USE_CATALOG, 2 extras and an update refused, a pinned
    install, a table the checks wouldn't accept, and no stages;
  - a bootstrap never moving a pin.
- **`test_envelope.py`, 7 new:** the create-only rule over 5 actions, and other addresses and stages.
- **The existing tests follow:**
  - a first bootstrap's record now has 3 writes (started, the pin, finished);
  - the test records pin a table by default, so the other tests keep their write counts;
  - the fake answers UC `tables/get`, and the Jobs fake knows plan runs and their output;
  - the messages for an unknown mode and a change outside plan or apply changed.

**Mutants: 36 of 36 killed:**
- the Job-only check, the bound group, the run's parameters;
- each plan-run check, `verify`, `complete`, the create-only rule, this apply's base;
- no approval passing, the approval never asked, the pin not required, a change applied again;
- each stage's subset check;
- the inputs not reused, no rename, the record before the inputs, the record not re-read, the change unnamed;
- approvals-table's targets, its refusal of other changes and of an update, its group, the table unchecked;
- a pin moved, no bootstrap pin;
- the id and group unchecked, every stage not required;
- the create-only rule off.

Three survived at first, each closed by a test: a run with two tasks, two envelopes, and an update the later create-only check also
refused, so the test now names approvals-table's own message.

**Not proved in a workspace (2b-4, with 2b-3b's notebook modes):**
- a Job run reading another run's output as cap-ci;
- `VERSION AS OF` on the warehouse;
- the volume's rename on UC volumes' FUSE;
- `-target` on a real older install (harness-sandbox-test's, release d7e7361).

**Limits:**
- **The admin app's code doesn't redeploy on apply.** CI runs `bundle run cap_admin` after a deploy; apply doesn't, so an upgrade
  leaves the command center on the old code. `bundle run` is a write the envelope can't hold, so it's an open decision for the owner,
  before 2b-4's v4 upgrade proof (plan.md);
- **What the envelope binds only through the release or the tree:**
  - a bundle stage with no resource changes deploys nothing, so file-only changes don't sync;
  - the artifacts a bundle uploads;
  - catalog_access's USE_CATALOG;
  - the inputs and record writes;
- **A terminal `run-now` can start apply or approvals-table** without the notebook's word, as with remove. The word guards the notebook
  only. Apply still needs the approval, and approvals-table its exact plan;
- **The rename on Volumes is unproven** (2b-4):
  - a half-renamed `<digest>/` stops later runs before the record, which fails closed but needs a manual delete of the folder;
  - a Job repair reuses the run ID, so it meets its own `.partial-<run>` and stops, naming it: delete it, then repair;
- **`-target` pulls in dependencies** (for example `databricks_grant.obs_ci` through `depends_on`). Any change there is refused. The
  real test is 2b-4's run on harness-sandbox-test's install of `d7e7361`;
- a stage's plan beyond the envelope stops the run, and only a new plan and approval go on: the same approval meets the same pair
  again.

**The notebook reads the new record fields** (the verifier's H1). Without this, reopen would refuse a partial install's record once a
bootstrap had pinned it:
- `cap_deploys_record` takes `approvals_table_id`, `applied_change` and `applied_at` with `read_record`'s own checks. A test runs 9
  cases through both and keeps the constants and patterns equal;
- reopen re-points a started, pinned record, and keeps its pin.

## PR-2b-3a-2: the installed inputs in every mode, EXTERNAL_USE_SCHEMA refused, an upgrade's command center (2026-11-28; the owner's review of #259)
**Claim:** after an apply, every mode reads the applied inputs, never `--config`'s stale version 0. An apply refuses a `cap_obs` that an
external engine could write. An upgrade ships the command center's code last, and a failure there undoes nothing, fails the run, and
resumes on a re-run of the same apply. Nothing is proved in a workspace yet: that's 2b-4's, with 2b-3b's notebook.

**The gap (the owner's finding on #259):** `environment_inputs` put `--config` at `config/<env>/` before anything read the record, so
version 0's kit.yaml decided the values. Two effects:
- an apply's warehouse and its first identity check came from version 0;
- a plan without `--change` on an applied environment planned version 0, and showed a false revert of the applied change.

#252's rule ("only `--change` reads them until PR-2b") is closed here. **The rule now: whenever the record has `inputs_digest`, every
mode overlays the applied inputs, not `--config`.** That's plan with and without a change, apply, remove, approvals-table and
bootstrap.
- **The order:** version 0's kit.yaml is read once, only to find the record: its `catalog` and `kit_folder`, which no change moves
  (`changes.IMMUTABLE`). The record is read once, for every mode. Apply, approvals-table, a change's plan and remove all use that one
  read; `applied_record`, `pin_table` and remove's Terraform stage still read it again before they act on it.
- **With `inputs_digest`:**
  1. the folder is read by `applied_inputs`' rules;
  2. its `config/<env>/` four go in place;
  3. without a change, the rest of the tree (`envs/`, tasks, skills) and `INPUTS` go in too (`put_inputs`, split out of
     `planned_change`), so the evals stage's wheel ships them;
  4. the values are read again, and must name the same `catalog` and `kit_folder`;
  5. step `applied_inputs` names the digest, the file count and the folder.
- **With a change,** `planned_change` takes that same tree, and then puts the change's whole tree in place.
- **Refused:**
  - a record naming applied inputs beside a release that carries `config/<env>/` itself. So once an environment has applied
    inputs, a direct cap-deploy run needs `--config` too, as the Job's always has;
  - applied inputs whose values move the catalog or kit folder;
  - a kit.yaml with no catalog;
  - **a plan without a change beside another environment's record** (one kit folder holds one environment's install). Every other
    mode already refused it: apply and approvals-table ("works on a finished install of <env>"), bootstrap (`install_record`), remove,
    and a change's plan (`planned_change`). None of them reads another environment's inputs.
- **Plan mode now reads the record** (it never wrote it): `test_plan_mode_only_reads_the_install_record` pins the one read.
- **A path the release and the applied inputs both hold** is refused by `put_inputs`, naming it. The release moves only through an
  apply, whose `apply_change` refuses a change that would shadow the new release, so the install can't reach that state through apply.
  A plan of another release without a change can meet it, and refuses.

**Decision 2: `EXTERNAL_USE_SCHEMA` on `cap_obs` is refused** (the owner). Before the approval is read, apply reads `cap_obs`'s
effective permissions (`approvals.external_writers`):
- **what it reads:** every grantee, page by page (`max_results=0` until no `next_page_token`, at most 1,000 pages). The catalog's grants
  and groups count. A plain catalog only, as everywhere else in approvals.py;
- **what refuses:** any principal holding `EXTERNAL_USE_SCHEMA`, checked by name, since `ALL_PRIVILEGES` doesn't include it. The refusal
  names the principals and the privilege only. A read that fails is refused by its class;
- **why:** an external engine's credentials can write the table's storage directly, and an approval's author is read from its Delta
  history, which such a write could forge;
- **the limit, the trust root:** anyone with direct access to the catalog's storage, a metastore or storage-credential admin, can still
  forge the history. No read here narrows that. The adopter docs say so in one line (quickstart step 4).

**Decision 1: an upgrade ships the command center's code** (the owner's decisions of 2026-11-28, as corrected). An upgrade is an apply
whose tree's release isn't its base's.
- **Every bundle deploys, even a plan of nothing but skips** (the owner's choice: after an upgrading apply, every bundle root holds the
  signed release).
  - **Why it's needed:** a plan lists resources, never files, and a deploy uploads the bundle's files before it applies the plan
    (`bundle/phases/deploy.go:188-214` @v1.26.0). Without the deploy, the admin stage would skip (the app's settings don't change), and
    the next step would redeploy the old source.
  - **What holds:** the re-plan must still be all skip, and the subset check is unchanged, since an all-skip plan holds no pair.
  - **What the run log shows:** such a deploy prints `files_only: "upgrade, plan all skip"` on its `<bundle>_deploy` step.
  - An inputs-only change never forces a deploy.
- **The command center's code, last, after the record moves: step `admin_code`.**
  1. `bundle run cap_admin -t <target>` as cap-ci, with the admin bundle's variables. `bundle run` uploads nothing: it deploys the app
     from its `source_code_path` (`bundle/run/app.go:136-142` @v1.26.0).
  2. One `apps get`: the active deployment SUCCEEDED from `<kit_folder>/.bundle/cap-admin/<env>/files/app`. The compute state isn't
     gated on.
  3. The record is read again, and must still name this release and change with the step owed. Then it gets `admin_code_at`, the time.
     If that read or write fails, the step says the code is deployed and the record doesn't say so (the verifier): the same apply
     run again deploys it again and records it.
- **The record field `admin_code_at`:**
  - an upgrade's record moves with it null (owed), and success sets it;
  - an apply after an upgrade whose step failed runs the step too, since the record still owes it. An inputs-only change leaves the
    field as it was;
  - `read_record` and the notebook's `cap_deploys_record` take it (null, or a time), and a test keeps the two equal.
- **A failure undoes nothing, and fails the run** (the owner: the Job run reads FAILED):
  - the step reads `ok: false`, with the reason;
  - `done` reads `ok: false`, `failed: "admin_code"`, `applied: true`, with rc 1;
  - the record has moved, the apply stands, and the step stays owed;
  - every way out of the step is a step: a refusal inside it (an unreadable reply or record) or any error becomes `ok: false` (the
    verifier).
- **The repair: the same apply, run again** (the owner's choice b).
  - It's the "already applied" short-circuit, which still runs after `job_run_check`.
  - With the step owed, it prints step `resume` and runs `admin_code` alone. It doesn't plan, read the plan run or read the approval
    again: redeploying the already-applied release's app code stays within the approval that applied it.
  - With the step done, or never owed, it does nothing, as before.
  - The notebook's FIX row (2b-3b) says to run apply again with the same word.

**Tests:**
- **`test_deploy_apply.py`, 23 new functions (27 cases), and one more case in an existing one:**
  - **the installed inputs in each mode:** plan without a change (the whole tree and `INPUTS` at every stage, the values from the
    applied kit.yaml), version 0, a change checked with the applied kit.yaml first, apply, remove, approvals-table and bootstrap;
  - **the refusals:** a release that carries the environment, inputs that move the catalog, a plan beside another environment's
    record, and an apply beside another environment's applied record;
  - **`EXTERNAL_USE_SCHEMA`:** held through the catalog (refused before the approval or any stage), an unreadable read, and the read
    (path and `max_results`) before the approval;
  - **an upgrade:** every bundle deployed with the files-only line, then the app's code after the record moves, with `admin_code_at`
    set;
  - **an inputs-only change** running neither, and one after a failed upgrade's step running it;
  - **failures:** four of the step (rc 1, applied, owed), and two ways out through a refusal or an error;
  - **the repair:** a re-run that resumes only the step, a paid step that does nothing, a record that moved during the step (not
    marked), a record that can't be marked, and a stopped compute not gated on.
- **`test_approvals.py`, 4 new:** every page read, `ALL_PRIVILEGES` not counted, endless pages refused, a catalog that isn't plain.
- **`test_bootstrap.py`, 4 new cases:** `admin_code_at` through both record readers. The equality test now covers it.
- **Existing tests:**
  - plan mode's record test now pins one read;
  - the record-changed apply test counts one read before the stages, not two;
  - the Permissions fake answers `cap_obs`'s effective permissions.

**Mutants: 37 of 37 killed.**
- **The gap, 9:** the version-0 overlay kept (the owner's), the digest ignored, any environment's record, config only, the whole tree
  always, the release-carries refusal off, the moved check off, the values not re-read, the values read twice.
- **Decision 2, 7:** the holders unchecked, a read error ignored, the step dropped, pages unread, `ALL_PRIVILEGES` counted, endless
  pages accepted, the catalog unchecked.
- **Decision 1 and the repair, 21:**
  - **the deploys:** an upgrade skipping no-change deploys, every apply as an upgrade, no files-only line;
  - **when the step runs:** never, or always, owed only on an upgrade;
  - **the step's checks:** the read unchecked, the source unchecked, `bundle run`'s exit code ignored;
  - **its record:** owed never recorded, success unrecorded, the re-read unchecked, a failed mark not caught, `admin_code_at`
    unchecked by either reader;
  - **the resume:** never, or always;
  - **a failure:** rc 0, a refusal or an error escaping the step;
  - plan mode beside another environment's record.
- One survived at first ("any environment", once plan mode refused another environment's record first). It was closed by the apply
  case above.

**Not proved in a workspace (2b-4):**
- the effective-permissions API with no `principal` and `max_results=0`, as cap-ci on its own schema;
- `bundle run cap_admin` as cap-ci after an upgrade, and a re-run resuming it;
- a deploy of an all-skip plan uploading the app's files, as cap-ci.

## The kit-admin skill's change-set loop, and `changes.py draft` (2026-11-28; the owner's option a, after 2b-3b)
**Claim:**
- The kit-admin skill walks a workspace install's change through 2b-3's path: draft, plan, the approver's word, apply, the record.
- The agent never approves.
- The draft comes from the release's own `changes.py`, verified first by a reviewed checkout's `build_wheel.py --verify-release`,
  so its digests are cap-deploy's by construction and no unverified release code runs on the admin's machine (the verifier).

Nothing is proved in a workspace yet: 2b-4's proof follows the skill's own steps.

**The owner's rules, as the skill now carries them** (`change.md`, "Workspace installs: the change-set loop"; a pointer in
`operate.md`; a row in `SKILL.md`'s "Things only a person can do"):
1. **The agent never approves.** An approval's author is a person in the approvers group. The agent drafts, uploads the draft, and
   explains the plan run's envelope in plain words with its hash. The admin runs approve, apply, approvals-table and repin in the
   notebook, from a handoff printed in the reply.
2. **The notebook's own words, word for word:**
   - approve's TODO ("type `approve <id> <envelope12> after plan run <run>` in confirm");
   - its DONE ("Run mode apply with change ... and plan_run ...");
   - approvals-table's and repin's words.
3. **The repair wordings:**
   - apply's `command center` FIX: run apply again with the same change and plan_run;
   - the trust-root line;
   - what a refused draft looks like (cap-deploy's two "rebase" refusals), and to draft again under a new id.
- **What a change set can change:** `config/<env>/`'s four files; `envs/<env>/` files the release doesn't ship; and new task folders
  and skill versions only. A path the release ships moves only with a release (the plan keeper; `apply_change`'s shadowing rule).
- **Each of the draft's refusals,** with its fix.
- `install.md`'s "nothing changes after a workspace install yet" limit now points to the loop, marked untested.

**`changes.py draft`** (`python3 -I <release>/ops/cap_kit_ops/changes.py draft ...`):
- **Where it runs:** on the admin's machine. It reads two local folders, writes one, and never touches a workspace.
- **Its inputs:** the installed inputs as downloaded (the applied folder with its INPUTS, or version 0's four files), and an edited
  copy.
- **What it writes:** the ops (add, modify, delete), each file's mode and SHA-256, and both digests, as `change.json` and `files/`.
- **Modes:** a download keeps no executable bit, so a path INPUTS lists takes its mode from INPUTS.
- **The checks before anything is written:**
  - both folders are real folders, never links;
  - INPUTS lines are well formed, the download is exactly what INPUTS lists, and it gives the record's `inputs_digest` when given;
  - the overlaid YAML is plain (`check_plain_yaml`, cap-deploy's own first check);
  - the draft is read back by `load_change` and applied by `apply_change` against the release's MANIFEST paths, as cap-deploy does.

  This happens in a `.partial` folder, renamed only when everything passes and removed otherwise.
- **What it leaves to the plan run:** kit.yaml's rules and the suites (`check_kit_yaml`, `check_inputs`), which need Terraform's YAML
  reader.
- **Its errors:** any refusal or unreadable download is one `changes.py:` line with rc 1, never a traceback.
- **Where it runs:** stdlib only. It runs as a script under `python3 -I`, which is tested. Under macOS's Python 3.9.6,
  `/usr/bin/python3 -I ops/cap_kit_ops/changes.py draft --help` printed its usage, rc 0. A draft run under 3.9 is unproven; the
  tests run it under 3.12.

**Tests: `test_changes.py`, 6 new (14 cases):**
- a draft from version 0, applied as cap-deploy applies it;
- a draft from an applied folder that keeps its listing's modes (add, delete, modify);
- 9 drafts cap-deploy would refuse, none written: nothing to draft, a non-input path, a link, deleting a required input, shadowing
  the release, a wrong record digest, a bad id, a bad release, YAML that isn't plain;
- a download that isn't its listing, a malformed INPUTS line, a linked folder, and an output folder already there;
- the script under an isolated Python, its success and its refusal;
- an unreadable download through `main`: one line, rc 1.

**Mutants: 16 of 16 killed:**
- **the download:** the listing check, a malformed INPUTS line accepted, the record digest, a linked folder followed;
- **the draft's checks:** the read-back, the apply, plain YAML;
- **the output:** overwritten, the partial kept;
- **the tree:** modes from the download, links followed, any path, nothing drafted, the id, a modify drafted as an add;
- **`main`:** catching less than every ValueError.

**Not proved in a workspace (2b-4):** the downloads and the upload with `databricks fs cp`, and the whole loop on harness-sandbox-test.

## PR-2b-4: the workspace proof on harness-sandbox-test (2026-11-28; Austin's go, relayed by the owner)
**Claim, as it runs:** PR-2b's path works end to end on a real install, taking clean room 4a's finished install of `d7e7361` through
these steps:
1. the approvals table;
2. an upgraded change, drafted, planned, approved by a person and applied;
3. a re-plan with no changes;
4. an idempotent re-apply;
5. an inputs-only change back.

No model tokens: the after-change eval run is PAUSED there, the bundle default, and its kit.yaml doesn't override it. Profile
`harness-sandbox-test` only. The script is `~/.cap-dev/tmp/m17/pr2b4/p2b4-proof.sh`, where every scripted step checks its expected state
and stops on a mismatch. The approvals and every notebook run are Austin's.

**The steps:**
1. **Auth** (read only): `current-user me` signs in as the admin, active.
2. **Stage release C** (main at `50f819e`, #268): `build_wheel.py --write-release`, then `--verify-release`, gave `release
   1b87cd0fa1929c9c3eed2c2a8a4b11b171549251dc45b31da9a44b9740fb7a4d = commit 50f819e675f59330c3a63cbca658d38fb65c815e, 1036 files`.
   The zip was uploaded to `cap_ops/releases/cap-kit-50f819e675f5.zip`.
3. **`state before`:** OK.
   - The record is finished on release `ff56505f333e…` (d7e7361), with no pin and version 0.
   - The Job is on the same release, with no `--approvers-group` yet.
   - Nobody holds `EXTERNAL_USE_SCHEMA` on `cap_obs`.
4. **`prepare` with release C** (Austin's notebook run): no TODO, FIX or STOP.
   - **DONE:**
     - `store`: release C's zip and its ops wheel (RECORD SHA-256 `566b36d5…`) in `releases/1b87cd0f…/`;
     - the `inputs` and `changes` volumes, and cap-ci's READ/WRITE and READ grants on them;
     - the approvers group `cap-approvers-7474655965767547-prod`, created with ID `80243556428122`, with Austin added.
   - **Already in place:** the 16 pre-flight checks (OK or INFO), the four SPs, the grants, the secret, and the stored inputs.
   - **Then `state before` again: OK.** The record and the Job are unchanged, and nobody holds `EXTERNAL_USE_SCHEMA`.
5. **`approvals-table`** (Austin's notebook run, with the word `create approvals table for prod on 1b87cd0fa192`):
   - the Job `cap-deploy-prod` (`673502739227031`) was reset to release C, with `--approvers-group 80243556428122`;
   - run `1021886210281909`, SUCCESS in 59 s;
   - Terraform planned exactly 3 creates (`databricks_sql_table.change_approvals`, `databricks_grant.change_approvals`,
     `databricks_grant.approvers_obs[0]`) and nothing else, applied them, and the final plan said "No changes";
   - `catalog_access` granted the group USE_CATALOG;
   - `table_pin` wrote `35f97a23-ba48-4259-b3a7-74e5440b0dc6`;
   - `done` kept the record on release `ff56505f…`.
   - **Then `state pinned`: OK.** The pin is set, the release kept, version 0; the Job is on C with the group; no EXTERNAL_USE_SCHEMA.
6. **The draft `p2b4-up`**, the skill's own steps:
   - version 0's four inputs were downloaded and the copy edited: kit.yaml gained `terraform.trace_view_days: "31"`, a key it didn't
     have;
   - then `python3 -I <release C>/ops/cap_kit_ops/changes.py draft`: one file, `modify config/prod/kit.yaml`; base
     `(ff56505f…, 4d710419…)` and tree `(1b87cd0f…, 1b303be3…)`;
   - uploaded with `databricks fs cp -r` to `cap_ops/changes/p2b4-up/` (change.json and files/).
7. **`approve` without the word** (Austin's notebook run; change `p2b4-up`):
   - the Job was reset to C, then plan run `848531794251761`, SUCCESS in 52 s;
   - its `change` step: `modify config/prod/kit.yaml [environment values changed: terraform.trace_view_days]`, no problems;
   - the envelope `c588a2316a04c5fa9cb6507fef5ff628ba7310631f4751b2f7630424f1667320` holds 8 changes over the 5 stages:
     - core, admin and telemetry: none;
     - terraform: `update databricks_sql_table.agent_session_costs` and `update databricks_sql_table.agent_turns`, the two trace views
       whose window is `trace_view_days`;
     - evals: the six Jobs `cap_evals_on_change`, `cap_harbor_codex`, `cap_harbor_regression`, `cap_harbor_terminus`,
       `cap_record_trials` and `cap_session_review`, updated to C's commit and wheel.
   - No delete, replace or access change. The notebook showed only the count rows, as #268 has it.
   - The TODO gave the word `approve p2b4-up c588a2316a04 after plan run 848531794251761`, and its preview said what an upgrade adds.
8. **`approve` with the word** (Austin, `approve p2b4-up c588a2316a04 after plan run 848531794251761`): `approve` DONE. "approved
   p2b4-up's plan run 848531794251761 (envelope c588a2316a04) as the admin; it counts for 24 h", read back. Its fix:
   "Run mode apply with change p2b4-up and plan_run 848531794251761." One row in `cap_obs.change_approvals_v1` is permanent, being
   append-only.
9. **`apply`** (Austin's notebook run; change `p2b4-up`, plan_run `848531794251761`): run `596811363159864`, SUCCESS in 130 s.
   - **Before any stage:**
     - `approved_plan` was run `848531794251761`, envelope `c588a231…`;
     - `external_use` passed;
     - `approval`: version 1 by the admin, approved 22:05:57Z, expiring 2026-11-29T22:05:57Z.
   - **The stages, each inside the envelope:**
     - core, admin and telemetry: `files_only: "upgrade, plan all skip"`, each re-planned to all skip;
     - Terraform: the 2 view updates applied, and the final plan said "No changes";
     - evals: the 6 Job updates deployed, then re-planned to all skip (24).
   - **Then:**
     - `inputs` wrote digest `1b303be3…` (4 files);
     - `install_record` moved to release C with that digest and `applied_change: p2b4-up`;
     - `admin_code` (`bundle run cap_admin`, then one read): SUCCEEDED from the bundle's source, and `admin_code_at` was set
       (22:09:50Z).
   - **The notebook:** `apply` DONE ("release 1b87cd0fa192, inputs 1b303be3b527, change p2b4-up applied"), and `command center` DONE
     ("it runs release 1b87cd0fa192's code").
   - **Then `state upgraded`: OK.** Release C, the applied inputs, `p2b4-up`, `admin_code_at` and the pin are all set; the Job is on C;
     no EXTERNAL_USE_SCHEMA.
10. **The re-plan** (one run-now of `cap-deploy-prod` in plan mode, no change): run `78666878225984`, TERMINATED SUCCESS.
    - `applied_inputs` read digest `1b303be3…` (4 files) from `cap_ops/inputs/prod/1b303be3…`, not version 0: #261's rule, on a real
      install.
    - core, admin, telemetry and evals were all skip (20, 2, 8 and 24). `terraform_plan` said "No changes", 102 unchanged.
    - `done` ok, the log not cut short. The script's `output … noop` check: "OK: no change anywhere, from the applied inputs".
11. **The same apply, run again** (Austin, twice: runs `662696155100627` in 38 s and `799125023092474` in 37 s, both SUCCESS).
    - Each read the applied inputs (`1b303be3…`) and ended `done` with `already_applied: p2b4-up`: "the record names this change on this
      release: nothing is planned, checked or written again".
    - No stage ran and nothing was written. `admin_code_at` was set, so no step was owed.
    - The notebook's `apply` row read DONE both times.
12. **`approve` of the applied id again** (Austin, change `p2b4-up`, confirm empty): STOP, "…install.json names p2b4-up applied already
    (at 2026-11-28T22:09:10Z): a redrafted change needs an id of its own, or its apply would do nothing". No Job reset, no plan run.
13. **The draft `p2b4-in`, inputs-only on release C**, the skill's steps from the applied inputs:
    - the applied folder `inputs/prod/1b303be3…` was downloaded, with its INPUTS; the copy removed the `trace_view_days: "31"` line,
      and nothing else;
    - `changes.py draft --installed-digest 1b303be3…` gave base `(1b87cd0f…, 1b303be3…)` and tree `(1b87cd0f…, 4d710419…)`;
    - **the tree digest is version 0's, byte for byte:** the change puts the inputs back exactly where the install started;
    - uploaded to `cap_ops/changes/p2b4-in/`.
14. **`approve` with a stale word** (Austin, change `p2b4-in`, confirm `yes`):
    - INFO: "the word in confirm isn't one for this change: a new plan run starts, and gives its own". No approval was inserted;
    - plan run `61521264433454`, SUCCESS in 53 s, read the applied inputs `1b303be3…`;
    - envelope `04148c7f5c14f4523a53adfa07d847534b6e1482c944c5d3f4f4973b7bdd5fc3`: 2 changes, only Terraform's two trace views
      (`agent_session_costs`, `agent_turns`), back to their default window;
    - evals all skip (24), since the release is the same. No delete, replace or access change, and the TODO carried no upgrade text;
    - the word: `approve p2b4-in 04148c7f5c14 after plan run 61521264433454`.
15. **`approve` with the word** (Austin, `approve p2b4-in 04148c7f5c14 after plan run 61521264433454`): DONE, approved as
    the admin and read back.
16. **`apply`** (Austin; change `p2b4-in`, plan_run `61521264433454`): run `381894239635862`, SUCCESS in 73 s. The inputs-only path:
    - `approval` version 2 by Austin; `external_use` passed;
    - every bundle stage "skipped: nothing to create": no `files_only` deploy, since the release didn't move;
    - Terraform: the 2 view updates applied, and the final plan said "No changes";
    - `inputs` wrote digest `4d710419…`, version 0's tree, into a new applied folder;
    - `install_record` names `p2b4-in`. No `admin_code` step: the release didn't move and nothing was owed.
17. **`state inputs`: OK.** Release C, inputs `4d710419…`, `p2b4-in` applied, `admin_code_at` kept, the pin, the Job on C with the group,
    no EXTERNAL_USE_SCHEMA.
18. **Cleanup:** `cap_ops/changes/p2b4-up` and `p2b4-in` were deleted, and both read back as gone.

**Proved on harness-sandbox-test:**
- **An older install gets its approvals table:** exactly 3 creates, then the pin.
- **The change set path end to end:**
  - a draft made by the release's own `changes.py`;
  - a plan run whose envelope a person approved by its word;
  - an apply held to that envelope, which re-read the approval from the table's history (the author is a direct member);
  - then the inputs, and the record last.
- **An upgrade:** every bundle's files deployed even with an all-skip plan, and `bundle run cap_admin` deployed the command center's
  code, with `admin_code_at` set.
- **The applied-inputs rule (#261):** a plan without a change, after the apply, read the applied folder and planned nothing anywhere.
- **The refusals and no-ops:**
  - the same apply run again does nothing (twice);
  - approve refuses an applied id;
  - a stale word (`yes`) starts a new plan run and inserts nothing.
- **An inputs-only change:** no file deploys, no `admin_code`, and the record kept `admin_code_at`. The inputs went back to version 0's
  digest byte for byte.

**No model tokens:** only cap-deploy, bundles and Terraform ran, with the after-change eval run PAUSED.

**What stays:**
- the kit, now on release C (`50f819e`), with kit.yaml back to its original bytes;
- `cap_obs.change_approvals_v1` and its two grants, with 2 approval rows, all permanent;
- the approvers group `cap-approvers-7474655965767547-prod` (ID `80243556428122`), with Austin in it;
- two applied folders in `cap_ops/inputs/prod/` (`1b303be3…`, `4d710419…`);
- release C's zip and wheel in `cap_ops/releases/`;
- the Job's run history.

**Open, not proved in a workspace** (the owner: unit-tested, and not needed for the MVP):
- the `EXTERNAL_USE_SCHEMA` refusal, which would need a grant to a scratch principal and its revoke;
- an `admin_code` failure and its resume, which would need a broken app deployment.

**A display nit seen in the run:** the notebook's `deploy job` row says "bootstrap mode" on every reset. That's the Job's default `mode`
parameter; each run's own `mode` is what runs, and the `deploy start` and `deploy job_run` rows show it.

## M4: one promoted baseline, end to end, on harness-sandbox-test (2026-11-28; Austin's "yes for M4", relayed by the owner)
**Claim, as it runs:** an oracle run is promoted to the environment's accepted baseline through PR-2b's change-set loop, and the gate
then judges the next run against it.
1. A change set adds `evals/harbor/envs/prod/accepted.yaml`.
2. It's planned, approved by the admin and applied, so the eval wheel ships it.
3. A second oracle run's gate picks that run as the release.

No model tokens: `agent=oracle` on `suites/smoke.yaml`, and the after-change eval run is PAUSED. Both runs carry the variant
`m4-baseline-proof`, which makes a release slot of their own. Plan: `~/.cap-dev/tmp/m17/m4-baseline/plan.md` (the owner's approval); script
`~/.cap-dev/tmp/m17/m4-baseline/m4-proof.sh`, plus 2b-4's for state, re-plans and cleanup.

**What the proof is, and what it isn't:** run 2's card reads `card.baseline` "release: job-<run 1> (accepted …)", and its
`baseline_run_ids` names run 1. **Its rung will read Incomplete, and that's expected, not a failure:** the smoke suite has one task, and
a verdict's interval needs at least 2 tasks shared with the baseline (`gate.py:197-199`). What M4 asks is the pinning: which run the
gate compares against.

**The steps:**
1. **`state`: OK.**
   - The record is finished on release C (`1b87cd0f…`), with inputs `4d710419…`, `p2b4-in` applied and pinned. Nobody holds
     EXTERNAL_USE_SCHEMA.
   - `harbor_trials` holds no rows on this install, and none with the proof's variant, so the slot is empty.
2. **Oracle run 1:** a run-now of `cap-harbor-regression` (`suite=suites/smoke.yaml`, `agent=oracle`, `attempts=1`,
   `variant=m4-baseline-proof`), run `337034073299341`.
   - TERMINATED SUCCESS, and every task SUCCESS: deploy_check, harbor, integrity, quality, review, gate, mlflow_run.
3. **Run 1 checked before any draft** (the owner's rule; SQL as the admin):
   - `harbor_trials`: 1 trial of `cap/fix-median`, reward 1.0, `reward_valid` true, harness `oracle`, variant `m4-baseline-proof`,
     no verifier integrity score;
   - `harbor_integrity`: `no_trajectory`, no hack rule;
   - `harbor_gate_results`: verdict **`no_baseline`** ("no baseline: no earlier run in its slot to compare with"), `card.baseline`
     "rolling: no earlier run in the slot", `card.verdict` incomplete.

   The legacy verdict `no_baseline`, never `incomplete`, is what lets the gate accept it (`gate.py:207-209`, `:1104`). It passed.
4. **The draft `m4-accept`**, with the release's own `changes.py draft`, from the applied inputs `4d710419…`, adds one file:
   ```yaml
   - run_id: "job-337034073299341"
     accepted_on: "2026-11-28"
     reason: "M4 proof: an oracle run of suites/smoke.yaml, variant m4-baseline-proof"
     by: "the admin"
   ```
   - It moves base `(1b87cd0f…, 4d710419…)` to tree `(1b87cd0f…, 93abb26b…)`.
   - It's uploaded to `cap_ops/changes/m4-accept/`.
5. **`approve` without a valid word** (the admin's notebook run, change `m4-accept`): `confirm` still held 2b-4's old word, so the
   notebook said so ("the word in confirm isn't one for this change: a new plan run starts") and approved nothing.
   - Plan run `1065403266840135`, SUCCESS in 57 s, read the applied inputs `4d710419…`. Its `change` step:
     `add evals/harbor/envs/prod/accepted.yaml [accepted runs changed]`, `in_wheel` now listing accepted.yaml, no problems.
   - **The envelope** `9f4da8c5fa7aa0c73989b578b716b36d6b2fda31d6b2842a89f602ce7aeaa580` holds 6 changes, all in evals: the six Jobs
     `cap_evals_on_change`, `cap_harbor_codex`, `cap_harbor_regression`, `cap_harbor_terminus`, `cap_record_trials` and
     `cap_session_review`, updated for the wheel's new content-hashed name.
   - **Nothing else:** core, admin and telemetry are all skip; Terraform has no changes (102 unchanged); no delete or access change; no
     upgrade text.
   - The word: `approve m4-accept 9f4da8c5fa7a after plan run 1065403266840135`.
6. **`approve` with the word** (the admin, `approve m4-accept 9f4da8c5fa7a after plan run 1065403266840135`): DONE, "approved m4-accept's
   plan run 1065403266840135 (envelope 9f4da8c5fa7a) as the admin; it counts for 24 h", read back. One row in
   `change_approvals_v1`, permanent.
7. **`apply`** (the admin's notebook run; change `m4-accept`, plan_run `1065403266840135`): run `282930062425793`, SUCCESS in 77 s.
   - **Checks:** `approved_plan` matched (evals 6, everything else 0); `external_use` passed; `approval` version 3, by the admin.
   - **The stages:**
     - core, admin and telemetry: "skipped: nothing to create", since the release is the same;
     - Terraform: no changes, and its apply skipped;
     - evals: deployed, so the new wheel (with `envs/prod/accepted.yaml`) went to `evals_code` and the 6 Jobs were updated, then
       re-planned to all skip (24).
   - **Then:** `inputs` wrote digest `93abb26b…` (5 files); `install_record` names `m4-accept`. No `admin_code`, since nothing was owed.
8. **The re-plan, no change:** run `381066332621629`, SUCCESS.
   - `applied_inputs` read `93abb26b…` (5 files, accepted.yaml among them).
   - core, admin, telemetry and evals were all skip (20, 2, 8 and 24). Terraform said "No changes".
   - The evals plan being all skip shows the wheel rebuilt from those inputs is the one deployed. `output … noop`: OK.
9. **Oracle run 2,** with the same parameters: run `788869118081295`, TERMINATED SUCCESS, every task SUCCESS. Its gate read the accepted
   run from the new wheel:
   - `harbor_trials`: 1 trial of `cap/fix-median`, reward 1.0, valid, harness `oracle`, variant `m4-baseline-proof`;
   - `harbor_integrity`: `no_trajectory`, no hack rule;
   - `harbor_gate_results`:
     - **`card.baseline` "release: job-337034073299341 (accepted 2026-11-28)"**;
     - **`baseline_run_ids` `["job-337034073299341"]`**, which is run 1, the release that accepted.yaml names;
     - verdict `incomplete`, for "1 task with valid trials in both this run and its baseline; the interval needs 2".
   - **The Incomplete verdict is expected, not a failure.** smoke has one task, and the ladder's interval needs at least 2 shared tasks
     (`gate.py:197-199`). What this proof checks is the pinning: the gate's baseline is the accepted run, chosen by the release rule.

**The undo (plan step 10) was dropped** (the owner, 2026-11-28). The accepted entry names only a run with variant
`m4-baseline-proof`, whose release slot no other run shares. The default slot's runs never see it, and the nightly and after-change
runs carry no variant. So it stays as the install's accepted.yaml, harmless.

**Proved on harness-sandbox-test, with no model tokens:** an oracle run, checked first (`no_baseline`, valid, no hack), was promoted
to the environment's release. The change set came from the release's own `changes.py`; the admin approved its plan (6 eval Job
updates for the renamed wheel, nothing else) by its word; and cap-deploy applied it within that envelope. The next run's gate read
`envs/prod/accepted.yaml` from the wheel it ships, and picked that run as its baseline.

**What stays:**
- 2 oracle runs' rows in `harbor_trials`, `harbor_integrity` and `harbor_gate_results`, and their MLflow runs and run folders. All
  append-only; variant `m4-baseline-proof`;
- 1 more approval row (the table holds 3);
- the inputs folder `93abb26b…`, now the applied one, with accepted.yaml naming `job-337034073299341`;
- the new eval wheel in `evals_code`;
- the Job run history.

**Cleanup:** the change-set folder `cap_ops/changes/m4-accept` was deleted, and read back as gone.

## Release D: an upgrade alone, M7a's card and M7b's restore, on harness-sandbox-test (2026-11-29; the owner's plan, Austin's notebook runs)
**Claim, as it runs:** the install moves from release C (`50f819e`, anchor `1b87cd0f…`) to main after M7a+b (#283), the release-only
change (#284) and S6a's permissions fix (#285), by a change set with no input change, through the notebook's approve and apply. The
plan run prints M7a's card, apply holds every stage to the envelope, and approvals-table's ALREADY path gives cap-admin its run
rights (M7b). No model tokens; the after-change eval run is PAUSED there. Script `~/.cap-dev/tmp/m17/release-d/rd.sh` (2b-4's,
adapted); every scripted step checks its state and stops on a mismatch.

**The first cut, D (`cde82ce`, anchor `8834bc3b…`), stopped at its plan, which writes nothing:**
- staged, prepared (both stores DONE) and `rd-up` drafted as an upgrade alone (files `[]`, base `(1b87cd0f…, 93abb26b…)`, tree
  `(8834bc3b…, 93abb26b…)`);
- plan run `589145970494871`: the change step read `upgrade only: no input changes`; core, admin, Terraform and telemetry planned as
  expected; then `evals_validate` failed. `bundle validate --strict` found 4 warnings, "'jobs' already has permissions set for
  '<cap-ci>' / '<cap-eval>' service principal name": S6a's two benchmark Jobs repeated the bundle's top-level permissions. The bundles
  workflow was disabled, so #282 merged without that check;
- **#285** dropped the repeats. Its proof was `bundle validate --strict -t kit` as the admin, with this install's inputs and a scratch
  `kit_folder` (deleted afterwards): 5 warnings before (the 4, plus the scratch folder's own ACL), 1 after (that ACL alone). While CI
  is off, any PR touching `bundles/**` runs that validate.

**The second cut, D2 (`0cac659`, #285's merge, anchor `42bff435077ecff9e5acb22c67abf917ee02f30c673882998ce43352743879f8`):**
1. **stage:** 1062 files, verified. A zip of the same name was already in `cap_ops/releases/`; it was byte for byte the one built
   (SHA-256 `4ee80372…`), since a release build is deterministic.
2. **`state before`: OK.** The record is finished on C, inputs `93abb26b…`, pinned, `m4-accept`; nobody holds EXTERNAL_USE_SCHEMA.
   The Job was still on D's spec from D's plan attempt, which the next approve resets.
3. **`prepare`:** `store` DONE twice (the zip, and the ops wheel with RECORD `fd1b69ba…`); everything else ALREADY or OK.
4. **The draft `rd-up2`** by D2's own `changes.py`: files `[]`, `upgrade_only: true`, base `(1b87cd0f…, 93abb26b…)`, tree
   `(42bff435…, 93abb26b…)`.
5. **`approve`, no word:** the Job reset to D2, with `deploy job access` OK (the owner alone). Plan run `490320939282331`, SUCCESS
   in 60 s.
   - **The envelope** `4e844f290c62d8639c198901a8b1cd18c2640fc67592fc851642ad0eb1e2f708`, 18 changes, none a delete or replace:
     - core 2: S5's volume `benchmark_sessions` and its grants;
     - Terraform 4: the `benchmark_examples` table and its grant, S6a's group `benchmark_runners` and cap-admin's member;
     - evals 12: the three benchmark Jobs and their permissions created, and the six existing Jobs updated to D2.
   - **The card (M7a), its first real print:** the envelope's SHA-256, `approvable: true`, no problems, `upgrade: true`, the approvers
     `[the admin]`, `approve_hours` 24. Its access rows are core's grants, Terraform's grant and group member, and the three Jobs'
     permissions. The notebook showed the same rows from the release's `envelope.card`.
   - The TODO read "The change: upgrade only: no input changes.", then the upgrade text, then the word
     `approve rd-up2 4e844f290c62 after plan run 490320939282331`.
6. **`approve` with the word:** DONE, approval version 4, by the admin, read back.
7. **`apply`:** run `243380696663516`, SUCCESS in 129 s.
   - **The checks:** `job_run` (mode apply, no ACL rule there); `approved_plan` matched; `external_use` passed; `approval` version 4,
     expiring 2026-11-30T17:35:47Z.
   - **The stages, each inside the envelope:**
     - core: the 2 creates deployed, re-planned to all skip;
     - admin and telemetry: `files_only: "upgrade, plan all skip"`;
     - Terraform: the 4 creates applied, and the final plan said "No changes";
     - evals: 6 creates and 6 updates deployed, re-planned to all skip (30).
   - **Then:**
     - `inputs`: digest `93abb26b…`, `written: false, reused: true` (the release-only path);
     - the record moved to D2 with the same inputs and `applied_change: rd-up2`;
     - `admin_code` SUCCEEDED (cap-admin from D2), then `admin_code_at` written.
8. **`state upgraded`: OK.** The record is on D2 with inputs kept at `93abb26b…`, `rd-up2` applied, `admin_code_at` set, still pinned;
   the Job is on D2.
9. **The re-plan,** run `497910107351727`: no change anywhere, from the applied inputs. Every bundle all skip; Terraform 106 unchanged.
10. **`approvals-table`, confirm empty:** `approvals table` ALREADY, then `command center runs` DONE. cap-admin's service principal
    `08ce6057…` may start the Job's plan and apply runs (CAN_MANAGE_RUN).
11. **`state runs`: OK.** The Job's direct ACL is exactly the owner's IS_OWNER and cap-admin's CAN_MANAGE_RUN.
12. **Cleanup:** `cap_ops/changes/rd-up` and `rd-up2` deleted, read back as gone.

**Proved on harness-sandbox-test, with no model tokens:**
- an upgrade with no input change drafts, plans, approves and applies, and reuses the applied inputs;
- cap-deploy's plan run prints the card, from the release's own rules, that the command center will bind its Approve to;
- the notebook's approve shows the same card;
- apply runs beside the guard;
- approvals-table's ALREADY path gives cap-admin its run rights, and nothing else.

**What stays:** approval row version 4 (append-only); S5's and S6a's new objects (the volume, table, group, member and the three
Jobs); D's and D2's stored releases; the Job on D2 with cap-admin's CAN_MANAGE_RUN, which release E's proof (M7c) needs.

## Release E: M7's proof on harness-sandbox-test, approve and apply from cap-admin's pages (2026-11-29; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** an admin applies a drafted change set from cap-admin instead of the notebook. They see the plan in plain words and
its envelope, approve with a button, apply with a button, and see the result, with no widget and no typed word. The approval is a row by
a person in the approvers group, bound to that plan run and envelope, and apply is held to the envelope.
1. The install moves from release D2 (`0cac659`) to main after M7c (#288), E (`b4ac161`), by the notebook, since D2's cap-admin has no
   change-set pages.
2. The pages then run four change sets: an input added (`m7-ui`), a stale one refused (`m7-stale`), its recovery (`m7-ui-2`), and the revert (`m7-ui-back`).
3. The edit is taken back through the pages (`m7-ui-back`), and the re-plan is empty.
4. Part 4, agy's `files.files` check, runs in a scratch app: its result is in `m17-spikes.md`, "M7's `files.files` check".

No model tokens: the after-change eval run is PAUSED there. Scripts `~/.cap-dev/tmp/m17/release-e/re.sh` (release D's, adapted) and
`~/.cap-dev/tmp/m17/files-check/fc.sh` (Part 4); every scripted step checks its state and stops on a mismatch.

### Before staging: the new gate rule
While CI is off, a PR touching `bundles/**` runs `bundle validate --strict -t kit` for each bundle it touches. M7c changed the admin
bundle's `app.yml`, so all four bundles were validated at E's commit, in a clean detached worktree, as the admin, with this install's
prod inputs and a scratch `kit_folder` (deleted afterwards, read back as gone). core, admin and telemetry: 0 warnings. evals: the
scratch folder's own ACL warning alone.

### Part 1: the upgrade to E, in the notebook
1. **stage:** commit `b4ac16155ea65954b025a1ecdc19faa7258250d9`, 1071 files, anchor
   `27af9f225a012a79be2e1b4caecce9574ecbba901e2fa1ba534fee5407034fda`. `state before`: OK (finished on D2, `rd-up2`, inputs
   `93abb26b…`, pinned, no EXTERNAL_USE_SCHEMA).
2. **A guard that refused live: the notebook's self-check.** The first `prepare` ran in an older notebook tab and stopped before
   storing anything: "this notebook isn't this release's ops/bootstrap.py". Both imported notebooks exported byte for byte as E's file.
   In E's own notebook, `prepare` read `notebook` OK, then `store` DONE twice (the zip, and the ops wheel with RECORD `34509078…`), and
   every other row was ALREADY or OK. The same self-check stopped one more `prepare` typed into the older tab, before an apply.
3. **`re-up`,** drafted by E's own `changes.py`: files `[]`, base `(42bff435…, 93abb26b…)`, tree `(27af9f22…, 93abb26b…)`.
4. **`approve`, no word:** the Job reset to E, and `deploy job access` OK, now reading "only you … and cap-admin's CAN_MANAGE_RUN (plan
   and apply only)": M7b's read-back accepting cap-admin's grant. Plan run `594049156742910`, SUCCESS in 53 s.
   - **The envelope** `0d855f8c35b57db5c952bdddc1131c55e76f2a5c0576e033cf64320059f0612e`, 10 changes, all updates and no deletes: admin 1
     (`resources.apps.cap_admin`, M7c's app description) and evals 9 (the Jobs, for E's commit and wheel). Core, Terraform (106
     unchanged) and telemetry: none.
   - **The card:** approvable, upgrade, no problems, the admin as approver, no access rows.
5. **A second guard that refused live: apply before approve.** The first `apply` (run `508442499513708`) stopped at its approval
   check, before any stage: "no approval of re-up for prod in cap_obs.change_approvals_v1". Its earlier checks had passed (`job_run`
   with cap-admin's grant beside the owner, `approved_plan`, `external_use`). The record stayed on D2, and nothing was written.
6. **`approve` with the word:** DONE, approval version 5 by the admin.
7. **`apply`:** run `251259411654624`, SUCCESS in 164 s. Checks: `job_run`, `approved_plan` (admin 1, evals 9), `external_use`, `approval`
   (version 5, 2026-11-29T18:35:26Z, valid to the next day). Stages: core and telemetry `files_only` ("upgrade, plan all skip"); admin
   deployed the app update; Terraform "nothing to create"; evals 9 updates deployed and re-planned to all skip (30). Then `inputs`
   reused (`93abb26b…`, `written: false`), the record moved to E (`applied_change: re-up`), and `admin_code` SUCCEEDED
   (`admin_code_at` 2026-11-29T18:39:17Z): cap-admin now ran E's code, with the change-set pages.
8. **`state upgraded`: OK. `state runs`: OK** (the Job's direct ACL exactly the owner's IS_OWNER and cap-admin's CAN_MANAGE_RUN: reset_job,
   approve and apply left it as it was). **The re-plan,** run `156295697900482`: no change anywhere, from the applied inputs.

### Part 2: the change-set loop, from cap-admin's pages
Austin opened cap-admin's root, then `/change-sets`. Every change set below was drafted by the release's own `changes.py` and uploaded
to `cap_ops/changes/`, and every button was a click: no widget, no typed word, no notebook.
1. **`m7-ui`: an input added.** `evals/harbor/envs/prod/prices.yaml`, agy's fitted draft (three models, `claude-sonnet-5`,
   `claude-sonnet-5-5` and `gpt-6-1-sol`, each `kind: fitted` from this workspace's own billing; no list prices, no other model),
   checked first with E's own `plain_yaml.problems()` and `gate.load_prices()`.
   - **Plan** (the button): run `1011711357312519`, SUCCESS in 53 s. Change `add evals/harbor/envs/prod/prices.yaml [prices changed]`;
     envelope `b5a2d885d6be965ec7105a46d82d0e2e0d10bef8d6ba3825d8faf7e49af3744a`, evals 9 updates (the wheel's new name) and nothing
     else; card approvable, one approver, no deletes, no access rows.
   - **Approve** (the button, "Approve envelope b5a2d885d6be"): the page then read "Approved by the admin (you) …; it counts until
     2026-11-30T18:48Z", with the one-approver note ("no second person reviewed this plan"). **The approval row** (version 6) reads
     "plan run 1011711357312519, approved in the command center", and its Delta history commit is a **WRITE by the admin**: the insert
     ran inside AppKit's `asUser`, on the real app (M7 spike a's check).
   - **Apply** (the button): run `646078630313363`, SUCCESS in 81 s. `approved_plan` matched, `external_use` passed, approval version 6;
     core, admin and telemetry skipped (nothing to create); evals deployed and re-planned to all skip (30); `inputs` written (digest
     `fc9f19d6…`, 6 files); the record names `m7-ui`. The page read "m7-ui is applied already".
   - **`state ui`: OK.** The Job's ACL unchanged.
2. **`m7-stale`: refused.** Drafted beside `m7-ui` on the same base (inputs `93abb26b…`): `terraform.trace_view_days` `"31"`. After
   `m7-ui` applied, Austin opened its page and confirmed it read stale, with its buttons off. The page's text for that status is
   statusOf's: "the install moved since this change was drafted (it's release `27af9f225a01`, inputs `fc9f19d69983`): ask the kit-admin
   agent to redraft it on the applied inputs" (Austin confirmed the status; the wording here is from the code, not a transcript of his
   screen).
3. **`m7-ui-2`: its recovery.** The same edit, redrafted on `m7-ui`'s inputs: base `(27af9f22…, fc9f19d6…)`, tree
   `(27af9f22…, 45983bf2…)`.
   - **Plan:** run `1050386920829717`, SUCCESS in 53 s. Envelope `7b9f12cd17dd…`: Terraform 2 updates, `agent_session_costs` and
     `agent_turns` (the two trace views whose window is `trace_view_days`), and nothing else; card approvable, no deletes.
   - **Approve:** version 7, "approved in the command center", a WRITE by the admin.
   - **Apply:** run `601933098709258`, SUCCESS in 76 s. Terraform applied the 2 updates and its final plan said "No changes"; core,
     admin, telemetry and evals skipped; `inputs` written (digest `45983bf2…`); the record names `m7-ui-2`. `state ui-2`: OK.
4. **`m7-ui-back`: the edit taken back,** drafted after `m7-ui-2` applied: base `(27af9f22…, 45983bf2…)`, tree `(27af9f22…, fc9f19d6…)`,
   so the install returns to `m7-ui`'s inputs (M4's plus `prices.yaml`).
   - **Plan:** run `445229943758136`, SUCCESS in 60 s. Envelope `175d9438fbb3d4af1634622b5d810e0711f380528dcdc07db77f3d364748d399`:
     Terraform 2 updates, the same two trace views, and nothing else; card approvable, no deletes.
   - **Approve:** version 8, "approved in the command center", a WRITE by the admin.
   - **Apply:** run `219035148751182`, SUCCESS in 71 s. Terraform applied the 2 updates and its final plan said "No changes". `inputs`
     reported digest `fc9f19d6…` with `written: false, reused: true`: it's the same content-addressed folder `m7-ui` wrote, so
     apply read it back as the tree instead of writing it again. The record names `m7-ui-back`.
   - **`state ui-back`: OK.** The inputs digest equals `m7-ui`'s, saved by `state ui`.
5. **The re-plan,** run `324740085203154`: no change anywhere, from the applied inputs. `state runs`: OK.
6. **Cleanup:** `cap_ops/changes/` `re-up`, `m7-ui`, `m7-stale`, `m7-ui-2` and `m7-ui-back` deleted, each read back as gone.

### Part 4: agy's `files.files` check
In a scratch app, never cap-admin's; its result, and why its GET and DELETE are inconclusive, are in `m17-spikes.md`, "M7's `files.files`
in a volume". The app, its service principal, its volume and its schema were deleted, each read back as gone.

### What the proof shows
- **The bar, met:** an admin planned, approved and applied four change sets from cap-admin's pages (`m7-ui`, `m7-ui-2` and `m7-ui-back` applied; `m7-stale` refused), with no widget and no typed word.
  The approval is the person's: a WRITE by the admin in the table's Delta history, read back from the workspace.
- cap-deploy's own checks ran at apply (`approved_plan`, `external_use`, `approval`), and each stage stayed inside the envelope.
- The app held only `CAN_MANAGE_RUN` on the Job throughout. Bootstrap, remove and approvals-table have no route in the pages.
- Two guards refused live and cost nothing: apply before approve, and the notebook's self-check on an older tab.
- **Not shown here:** an upgrade planned from the pages (a live case needs a third release; statusOf's "upgrade" status is covered by
  the unit tests).

### What stays
- Approval rows, versions 5 to 8 (append-only).
- `prices.yaml` applied: the gate's table and cost previews now show `$` for the three fitted models.
- E's stored release in `cap_ops/releases/`, and the Job on E.
- The inputs folders `fc9f19d6…` (`m7-ui`'s, and again `m7-ui-back`'s) and `45983bf2…` (`m7-ui-2`'s). The install's current inputs are `fc9f19d6…`.

## Release G: S6b's permissions, the benchmark wizard and the Codex wiring, on harness-sandbox-test (2026-11-29/30; the owner's plan, Austin's notebook runs and click)
**Claim, as it runs:** the install moves from E to main after #294 and #292 through the notebook, with the card read against the
expected 16 changes; S6b's permissions read back as the direct grants they should be; and one real upload from cap-admin's Benchmarks
page writes a synthetic session into a volume cap-admin's principal holds no grant on, with the signed-in person's own token. No model
tokens: Step 3's "Start generation" was never clicked. Scripts `~/.cap-dev/tmp/m17/release-g/rg.sh` (release E's, adapted) and
`~/.cap-dev/tmp/m17/evals-perms/validate.sh`.

**The result, in one line:** the upgrade, the permissions and the upload mechanism passed; **the registry row failed, and with it the
list, the generate gate and retention are unproven: nothing in the repository inserts a row into `cap_evals.benchmark_examples`.**

### Before staging
1. **The commit:** `63eed5b6afa762fb8701adcf9f6db4b774e47579`, main after #294 (`343fd28`, S6b's permissions) and #292 (release E's
   evidence). `git diff --stat 619e980 63eed5b` lists six files and nothing else: #294's `bundles/core/resources/volumes.yml`,
   `infra/terraform/workspace/eval_results.tf`, `infra/terraform/workspace/tests/kit.tftest.hcl` and
   `evals/harbor/tests/test_session_intake.py`, and #292's `docs/evidence/m17-cap-deploy.md` and `m17-spikes.md`.
2. **`bundle validate --strict -t kit`, all four bundles,** in a clean detached worktree at that commit, as the admin, with this
   install's prod inputs and a scratch `kit_folder`: core, admin and telemetry 0 warnings (rc 0); evals one warning, the scratch
   folder's own ACL ("workspace folder has permissions not configured in bundle"), which strict mode makes rc 1. The scratch folder was
   deleted and read back as gone.

### Part 1: the upgrade to G, in the notebook
1. **stage:** 1084 files, MANIFEST SHA-256 and anchor `06b0b611933dcb5c9943c7553663b1cc8c867ffeb82bc203eb9e21ed9393aa19`. The upload line
   read "skipped; already exists", and `prepare`'s two `store` rows read ALREADY where the plan said DONE: **G's zip and ops wheel were
   in the volume before this run's stage**, put there by an earlier stage and prepare this session didn't run. I downloaded the stored
   zip and compared: byte-identical to the local build (SHA-256 `9c37217525ee…0274a9`, 20,680,097 bytes), and `prepare`'s `release`
   row checked MANIFEST against the typed anchor. `state before`: OK (finished on E `27af9f225a01`, inputs `fc9f19d69983`, last change
   `m7-ui-back`, pinned, the Job on E, no `EXTERNAL_USE_SCHEMA` holder).
2. **`prepare`** in G's own notebook: `notebook` OK ("this notebook is the release's ops/bootstrap.py"), `release` OK, every
   pre-flight row OK or INFO, the identities, access, inputs and expiry rows ALREADY, and no TODO, FIX or STOP.
3. **`g-up`,** drafted by G's own `changes.py` as an upgrade alone: files `[]`, base `(27af9f22…, fc9f19d6…)`, tree
   `(06b0b611…, fc9f19d6…)`, `upgrade_only: true`.
4. **`approve`, no word:** the Job reset to G's spec; `deploy job access` OK (the owner and cap-admin's `CAN_MANAGE_RUN`, plan and apply
   only). Plan run `947738227199560`, SUCCESS in 63 s.
   - **The envelope** `74dae210c88e766a0e75854393a3c0a8e3177a9a3c00861999d244d471dd09e5`: 16 changes over 5 stages, **no replace and
     no revoke**, matching what the design said before the run:

     | Stage | Changes |
     |---|---|
     | core | 2: `update resources.volumes.benchmark_sessions` (its comment) and `delete:state_only resources.volumes.benchmark_sessions.grants` |
     | admin | 1: `update resources.apps.cap_admin` (the app's settings gain the `files.files` user scope) |
     | terraform | 4 creates, all `databricks_grant`: `benchmark_sessions_eval`, `benchmark_sessions_approvers`, `approvers_evals[0]`, `benchmark_examples_approvers` (106 resources unchanged) |
     | telemetry | 0 |
     | evals | 9 updates: the three benchmark Jobs, `cap_evals_on_change`, `cap_harbor_codex`, `cap_harbor_regression`, `cap_harbor_terminus`, `cap_record_trials`, `cap_session_review` |

   - **How the card was read:** core's one "delete" is state only. A bundle's grants list revokes principals it doesn't list, so the
     volume's grants moved to Terraform, and the CLI's direct engine has no backend delete for a grants list
     (`bundle/direct/dresources/grants.go:158-161`, v1.26.0): nothing is revoked in the workspace. core's update is the volume's
     comment. Terraform's four creates are the only access change, and its "access" row named exactly those four.
   - **The card:** approvable, upgrade, no problems, the admin as the one approver, 24 h to approve. The add-only `USE_CATALOG` check
     found both principals already holding it.
5. **`approve` with the word** `approve g-up 74dae210c88e after plan run 947738227199560`: DONE, approval version 9,
   2026-11-30T00:41:32Z, counted for 24 h, by the admin.
6. **`apply`,** run `768679018032221`, SUCCESS in 180 s. Checks: `job_run`, `approved_plan` (core 2, admin 1, terraform 4, telemetry 0,
   evals 9), `external_use`, `approval` (version 9). Stages: core deployed and re-planned all skip (21); admin deployed and re-planned
   all skip; Terraform applied its 4 creates and its final plan said "No changes"; telemetry `files_only` ("upgrade, plan all skip");
   evals deployed 9 updates and re-planned all skip (30). Then `inputs` reused `fc9f19d6…` (`written: false`), the record moved to G
   (`applied_change: g-up`, 2026-11-30T00:44:48Z), and `admin_code` SUCCEEDED (`admin_code_at` 2026-11-30T00:45:28Z).
7. **After:** `state upgraded` OK (on G, inputs kept, `g-up` applied, pinned, the Job on G, no `EXTERNAL_USE_SCHEMA`); `state runs` OK
   (the Job's direct ACL exactly the owner's `IS_OWNER` and cap-admin's `CAN_MANAGE_RUN`); **the re-plan,** run `999519966410066`:
   core 21 skip, admin 2, Terraform "No changes" (110 unchanged = 106 + the 4), telemetry 8, evals 30, so no change anywhere. cap-admin
   reads RUNNING with a SUCCEEDED deployment, and `user_api_scopes` now `sql`, `ai-gateway`, `workspace.workspace:read`, `files.files`.

### Part 2: S6b's permissions, read back (`rg.sh grants`: OK)
The direct grants on each securable, as read through the Unity Catalog permissions API:

| Securable | Direct grants |
|---|---|
| volume `benchmark_sessions` | cap-eval `READ_VOLUME`, `WRITE_VOLUME`; the approvers group `WRITE_VOLUME` only; **nothing for cap-admin's service principal** |
| schema `cap_evals` | the approvers group `USE_SCHEMA` only; cap-eval and cap-ci `CREATE_TABLE`, `USE_SCHEMA`; cap-trial `USE_SCHEMA`; the admin `USE_SCHEMA` |
| table `benchmark_examples` | cap-eval `MODIFY`, `SELECT`; the approvers group `SELECT` |

**What this read can't show:** the admin's effective privileges on the volume are `ALL_PRIVILEGES` and `MANAGE`, inherited from the
catalog, so the admin's own writes can't separate the approvers group's `WRITE_VOLUME` from the admin's own rights. That the group's
grant lets a plain approver write is shown by the read-back only.

### Part 3: one upload from the Benchmarks page (Austin's clicks; agy's synthetic file `s6b_proof_syn_01.jsonl`, 1,199 bytes)
The file holds synthetic strings and two fake credential-shaped tokens, to show redaction end to end. Example id `s6b_proof_syn_01`,
label `good`, work type `bug-fix`.

**The first attempt failed with a 403.** The page read: "permission denied writing to
`/Volumes/<catalog>/cap_evals/benchmark_sessions/_staging/s6b_proof_syn_01/session.jsonl`: your account needs WRITE_VOLUME on
`<catalog>.cap_evals.benchmark_sessions`". The app's log shows `POST /api/cc/benchmarks/upload` 403 (241 bytes) at 00:53:25Z.
- **Why that sentence misled:** the route maps every 403 from the Files API to it (`server/benchmarks.ts:252-256`), whatever its cause.
  The first read therefore went to the grants, which were fine: the effective-permissions API (read only) gave the approvers group
  `WRITE_VOLUME` directly and the admin `ALL_PRIVILEGES` and `MANAGE` from the catalog.
- **Nothing was written:** `_staging/` empty, no registry row, and no intake run (the route fails before it starts the Job).
- **The fix, and the cause as inferred:** Austin cleared the app's cookies, which brought the consent prompt back (which scopes it
  listed wasn't recorded), signed in again and repeated the upload: `POST` 200 (177 bytes) at 00:56:34Z. The likely cause is a user
  token issued before G added `files.files`, which a browser session keeps until it signs in again. **That is inferred, not shown by a
  log line:** the app's log (the 392 lines it kept) holds the HTTP access lines only, with nothing from `putVolumeFileAsUser` about
  the Files API's status or error class. The page's message should tell a missing scope from a missing grant, and the route should
  log the upstream status and error code, never a header or a token: both are release H's.

**The second attempt, read back as the admin** (`rg.sh upload s6b_proof_syn_01` and a download of the two files):
- **The intake run** (`cap-benchmark-intake`) `190553465560417`: SUCCESS in 227 s (task `ingest_example`, 222 s), `example_id`
  `s6b_proof_syn_01`, `created_by` the admin. A run's creator is the Job's run-as, so who started it can't be read back.
- **The volume:** `benchmark_sessions/s6b_proof_syn_01/` holds `trajectory.json` (1,691 bytes) and `metadata.json` (728 bytes);
  `_staging/s6b_proof_syn_01/` is gone.
- **The content, without printing it:** `trajectory.json`'s SHA-256 `266f8d2930150cb2125aa470d789dbc205ff8f922413ef92326a5ab671f98bb8`
  equals both agy's expected value (from a local run of `session_intake.py --ingest`) and `metadata.trajectory_sha256`. 3 steps,
  `ATIF-v1.7`, `source_kind` `claude_code`, `harness` `claude-code`, label `good`, work type `bug-fix`, `created_by` the admin;
  `retention_expires_at` and `adopted_at` both null. **Neither fake token appears in either file;** `trajectory.json` holds 3
  `<redacted>` markers. The Job's task logs weren't searched for them.
- **The mechanism:** cap-admin's service principal holds nothing on the volume (Part 2), and the PUT succeeded, so it ran as the
  signed-in person's token: the same mechanism the scratch app showed in `m17-spikes.md`, now on the real app and volume.

**FAILED: the registry row.** The check expected "one `benchmark_examples` row, active, `created_by` the admin". **The table has 0
rows.** `session_intake.py --ingest` (`ingest_example`, `main`) writes only the volume files and prints a summary; the only table
statement in the intake and generator code is retention's `UPDATE`. No Python, TypeScript, YAML or Terraform file in the repository inserts a row. Read from
the code, and not exercised in the workspace:
- the page's "Use existing example" list reads that table, so it would show nothing;
- `/generate` refuses with a 404 unless every example id is an active row (`assertCanReadActiveExamples`, `server/benchmarks.ts:114-141`);
  Step 3 shows the id only because the wizard carries it over from Step 2, and **"Start generation" was not clicked**: it starts a
  generator Sandbox and three proof Sandboxes through the model gateway, and the cost panel read "unknown" (0 valid trials of
  `coding_default` in this workspace; it needs 3);
- retention (`purge_table_expired`) selects expired active rows from that table, so **it can never remove an uploaded example**.
  The 30 days also start at adoption (`adopted_at` is null here). The example therefore stays until someone deletes its folder.

### What the proof shows
- **The upgrade:** an admin took G through the notebook with a card matching the design: 16 changes, no replace, no revoke, the only
  access changes four Terraform grants to the approvers group and cap-eval. The re-plan is empty, and the Job's access list was
  untouched.
- **S6b's permissions:** the volume's direct grants are cap-eval's and the approvers group's `WRITE_VOLUME`, cap-admin's principal holds
  none, and the schema and table grants are as designed.
- **The upload mechanism:** the page's PUT ran as the person, the intake run redacted and stored the session, and staging was cleaned.
- **Not shown:** the registry row, the examples list, the generate gate and retention (nothing inserts the row); a plain approver's
  write (the admin holds the catalog's `ALL_PRIVILEGES`); the Job's logs free of the fake tokens; what the consent prompt listed; GET
  and DELETE as the user (still untested).
- **Found:** S6a and S6b shipped an intake that never registers its example. Release H's fix is the owner's and agy's, and isn't part of
  this evidence.

### What stays
- Approval row version 9 (append-only).
- Terraform's four grants.
- G's stored release in `cap_ops/releases/`, and the Job on G. The install's inputs are unchanged (`fc9f19d6…`).
- `s6b_proof_syn_01` in `benchmark_sessions` (its two files): synthetic, harmless, left on purpose with no hand-written row and no delete.
  Retention won't remove it (no row), and it's re-uploaded after release H.
- `cap_ops/changes/g-up` was deleted, read back as gone.

## Release H: the registry row, the upload's 403 text, the first upgrade approved and applied from the page, and a preview flip the envelope guard caught, on harness-sandbox-test (2026-11-30; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from G to main after #295, #296 and #297 as an upgrade alone, planned in the notebook and then
approved and applied by Austin from cap-admin's Change sets page (the first upgrade done that way; release E's pages covered same-release
changes only). Then one upload from the Benchmarks page registers its example in `cap_evals.benchmark_examples`, which G showed nothing
inserted, and the page's list and the generate gate see it. No model tokens: "Start generation" was never clicked. Scripts
`~/.cap-dev/tmp/m17/release-h/rh.sh` (release G's, with a stricter `upload` check) and `~/.cap-dev/tmp/m17/evals-perms/validate.sh`.

**The result, in one line:** everything passed, **but the first apply was refused live**: between the plan and the apply, two Unity Gateway
previews turned off, Terraform's plan gained a create outside the approved envelope, and cap-deploy's guard stopped before writing anything
in that stage. After Austin turned both previews back on, the same approval applied cleanly.

### Before staging
1. **The commit:** `f2fcfb3ec555aff86a4903a6f264fb204eeecd43`, main after #295 (`b728188`, G's evidence), #296 (`bacccb5`, the intake registers
   its example) and #297 (`f2fcfb3`, the 403 classification and logging, plus tests of the examples list and the generate gate).
   `git diff --stat 63eed5b f2fcfb3` lists six files and nothing else: `bundles/admin/app/server/benchmarks.ts` and `benchmarks.test.ts`,
   `bundles/evals/resources/jobs.yml` (the intake Job's description and one argument, `--table=<catalog>.cap_evals.benchmark_examples`),
   `docs/evidence/m17-cap-deploy.md` (+139), `evals/harbor/cap_harbor/session_intake.py` and `evals/harbor/tests/test_session_intake.py`;
   720 insertions and 51 deletions.
2. **`bundle validate --strict -t kit`, all four bundles,** in a clean detached worktree at that commit, as the admin, with this install's
   prod inputs and a scratch `kit_folder`: core, admin and telemetry 0 warnings (rc 0); evals the scratch folder's own ACL warning
   alone (rc 1 under strict). The scratch folder was deleted and read back as gone.

### Part 1: staging, and the plan in the notebook
1. **stage:** 1084 files, MANIFEST SHA-256 and anchor `b4f4f85f9d6883e4da01ff78e127140206027ccf7cd8cd4c5314ae5021a4fe43`, zip SHA-256
   `fba7b3b35f3c…d2930b` (20,689,640 bytes). Austin ran it from his own terminal after a first attempt failed on a full disk (it left
   no partial worktree; about 22 GB were free after clearing). The staged zip is byte-identical to the local build, and the imported notebook is
   identical to the release's `ops/bootstrap.py`. `state before`: OK (finished on G `06b0b611933d`, inputs `fc9f19d69983`, last change
   `g-up`, pinned, the Job on G, no `EXTERNAL_USE_SCHEMA` holder).
2. **A mistake the notebook made harmless:** the first `prepare` ran with the `mode` widget still on `check`, which only reads: both `store`
   rows read TODO and nothing was stored. Re-run with `mode` = `prepare`: both `store` rows DONE (the zip; the ops wheel, RECORD
   `e009f37da84d…14b6ab`), no TODO, FIX or STOP.
3. **`h-up`,** drafted by H's own `changes.py` as an upgrade alone: files `[]`, base `(06b0b611…, fc9f19d6…)`, tree `(b4f4f85f…, fc9f19d6…)`.
4. **`approve`, no word:** the Job reset to H; `deploy job access` OK (the owner and cap-admin's `CAN_MANAGE_RUN`). Plan run
   `474274278836198`, SUCCESS in 57 s, ended 2026-11-30T04:16:31Z.
   - **The envelope** `545af16cbca461d6c5133c139af0df2774ad4f3da28fb289efa7ab38a94e9418`: 9 changes, all `update resources.jobs.*` in evals
     (`cap_benchmark_generate`, `cap_benchmark_intake`, `cap_benchmark_retention`, `cap_evals_on_change`, `cap_harbor_codex`,
     `cap_harbor_regression`, `cap_harbor_terminus`, `cap_record_trials`, `cap_session_review`). core, admin, Terraform (110 unchanged)
     and telemetry: 0. **admin read 0, not the 1 the design allowed:** the app resource's own config didn't change, since only server code
     did and no scope. The upgrade still uploads every bundle's files, and `admin_code` deploys the new app code last.
   - **The card:** approvable, upgrade, no problems, the admin as the one approver, 24 h. No replace, no revoke, no grant, no access row.
   - **The page's status before the reset: not observed.** Its text comes from the code, not from Austin's screen: an "upgrade" status
     with every button off, reading "an upgrade to release `b4f4f85f9d68`, and cap-deploy-<env> runs release `06b0b611933d`: plan it in
     the notebook (approve, with no word) … then approve and apply it here" (`change-binding.ts:324-329`).
5. **A hold:** the owner held H for a plan change (the message reached this session at 04:22Z) and lifted it at 04:55Z. Read back at 04:55Z, nothing had moved: the
   record on G, the Job on H, no `h-up` approval row, no active run.

### Part 2: approve and apply from the Change sets page
1. **Approve:** on `h-up`'s page Austin pressed "Approve envelope" (I had asked him to check the envelope prefix `545af16cbca4` and the
   nine evals updates first; he didn't report what he saw). The page read "Approved by <the admin> (you) just now; it counts until 2026-12-01 04:56Z", with the one-approver note
   ("You're the approvers group's only member, so no second person reviewed this plan"). **The approval row,** version 10: note "plan run
   474274278836198, approved in the command center", and its Delta history commit is a **WRITE by the admin**.
2. **The first Apply was refused,** run `269975497868717`, 04:57:17Z to 04:58:49Z, RUN_EXECUTION_ERROR. Its checks passed (`job_run`,
   `approved_plan` 0/0/0/0/9, `external_use`, `approval` v10); core and admin uploaded their files and re-planned all skip. At Terraform it
   printed "Plan: 1 to add" with 109 unchanged: **`create restful_resource.coding_agent_config`**. The guard stopped the run: "terraform: the
   plan goes beyond the approved envelope: create restful_resource.coding_agent_config. Nothing in this stage was written: plan the change
   again, and approve that plan". Not reached: telemetry, evals, `inputs`, the record and `admin_code`. **What the page showed Austin for
   the failed run (its status word and text) wasn't recorded.** That apply's Terraform plan ran about 42 minutes after the approved plan
   ended (04:16:31Z).
3. **The cause, as far as it was read** (all read only):
   - The coding-agent config API answered every read with "Coding agent configuration requires the Unity Gateway Managed Configuration
     preview; ask your workspace administrator to enroll this workspace", so the `restful` provider saw the resource as missing.
   - At 05:00Z `unity_gateway_managed_config` and `unity_ai_gateway_service_policies` read **effective false with no explicit value**.
     `governed_vibe_coding`, `agent_monitoring` and `genie_uc_skills` were explicit true; `ai_gateway_ga_ws` (GA) was unset and effective
     true, and stayed so. The notebook's pre-flight 2 had read all six on at H's `prepare` and at the no-word `approve` (04:16Z). So the two
     Beta previews, which had no explicit value, read effective false by 05:00Z after reading true at 04:16Z; why is unknown.
   - **The audit shows one account-level change in that window:** `system.access.audit`, this account, `setSetting`, `ai_gateway_v2_preview`
     with value `{"enabled": false}`, scope `account`, status 200, at **04:38:41.872Z**, by a person (not looked up). Earlier account events
     since 11-28 are `govhub_security` and `account_gov_hub`. **That the account change caused the flip is not proven;** it fits the timing
     and the two Beta previews' behaviour, and nothing else changed in the window.
4. **The recovery:** Austin turned both previews on at workspace level, which the audit shows as `setSetting` events at **05:03:52Z**
   (`unity_gateway_managed_config`) and **05:05:38Z** (`unity_ai_gateway_service_policies`). A 30-second watch first saw the config API
   readable at 05:05:44Z. Read back at 05:06:04Z: both explicit true and effective true; the API answers with 1 config (`spec_version` 1).
   **No account-level event follows the 04:38Z one** (the audit was current to 05:24Z), so the account value may still be off: an explicit
   workspace value held without it. Approval v10 was unused and in date.
5. **The second Apply** (the same approval, from the page), run `382228240675197`, 05:08:25Z, SUCCESS in 127 s. Checks: `job_run`,
   `approved_plan` 0/0/0/0/9, `external_use`, `approval` v10. core, admin and telemetry uploaded files and re-planned all skip; Terraform
   planned "No changes" (110 unchanged), applied "nothing to create", and its final plan said "No changes"; evals deployed 9 updates and
   re-planned all skip (30). `inputs` reused `fc9f19d6…` (`written: false`), the record moved to H (`applied_change: h-up`), and
   `admin_code` SUCCEEDED (`admin_code_at` 2026-11-30T05:10:27Z); cap-admin's deployment SUCCEEDED at 05:09:48Z from the bundle path, with
   its scopes unchanged.
6. **After:** `state upgraded` OK (on H, inputs kept, pinned, no `EXTERNAL_USE_SCHEMA` holder); `state runs` OK (the Job's direct ACL exactly
   the owner's `IS_OWNER` and cap-admin's `CAN_MANAGE_RUN`); `grants` OK, identical to G's read-back; **the re-plan,** run
   `1101055418076670`: core 21 skip, admin 2, Terraform "No changes" (110), telemetry 8, evals 30, so no change anywhere.

### Part 3: the registry row, the list and the generate gate (agy's synthetic file `s6b_proof_syn_02.jsonl`, the same 1,199 bytes as G's)
Austin uploaded the file from the Benchmarks page as `s6b_proof_syn_02` (label `good`, work type `bug-fix`) and the page
reported success. No 403 or other refusal was reported this time.
- **The intake run** `435935442051905`: SUCCESS in 236 s, `created_by` the admin.
- **The registry:** `cap_evals.benchmark_examples` holds **exactly one row** for the id, `active` true, `source_kind` `claude_code`,
  `harness` `claude-code`, label `good`, work type `bug-fix`, `step_count` 3, `trajectory_sha256`
  `266f8d2930150cb2125aa470d789dbc205ff8f922413ef92326a5ab671f98bb8`, `created_by` the admin, `created_at` 2026-11-30T05:21:26.676Z;
  `adopted_at`, `retention_expires_at`, `deleted_at` and `deleted_by` all null.
- **The volume:** `s6b_proof_syn_02/` holds `trajectory.json` (1,691 bytes) and `metadata.json` (737 bytes); `_staging/` is empty. The
  file's SHA-256 equals the row's and agy's expected value; 3 steps; 3 `<redacted>` markers; **neither fake token is in either file**
  (the Job's logs weren't searched). G's `s6b_proof_syn_01/` is untouched.
- **The list:** Austin confirmed Step 1's "Use existing example" tab shows what the proof steps expected (his words: "yes I see what's
  expected"); I didn't see the screen, so the fields on it aren't recorded.
- **The generate gate, one probe** (the owner's condition: one request, a wrong digest, no Start generation): from the signed-in page's
  console, `POST /api/cc/benchmarks/generate` with `confirmed: true`, `previewDigest` 64 zeros and `exampleIds` the new id. **HTTP 409**, body
  keys `error`, `preview`, `previewDigest`, error "cost preview changed (unknown): review and re-confirm the refreshed preview before
  starting generation", no `run` key. In the route (`server/benchmarks.ts:698-741`) the 409 comes after `assertCanReadActiveExamples` as
  the person (a 404 if the id isn't an active row) and before `findJobId` and `runNow`, so the gate admitted the id and nothing started.
  `cap-benchmark-generate` has 0 runs, before (01:54Z) and after (05:34Z).
- **The cost panel read "unknown":** expected. It reads `prices.yaml` from `releases/config/<env>/…`, which never holds it (a fix for
  release I), and the workspace has no usage history for the model. Start generation was not clicked.
- **The 403 text of #297 wasn't provoked:** it can't be on purpose, so its new classification and logging stay unproven by a live run.

### What the proof shows
- **The upgrade, approved and applied from the page:** the approval is the person's (a WRITE by the admin in the table's history), apply
  held every stage to the envelope, and the record, inputs and `admin_code` followed. The Job's access list stayed the owner plus
  cap-admin's run rights throughout.
- **The guard, live:** an apply on a 42-minute-old approved plan, with the world changed under it, wrote nothing in the stage that
  changed, and said what to do.
- **S6b's registry:** the intake registers its example, the list and the generate gate see it, and the row's fields are as designed.
- **Not shown:** the page's status words for the refused run, and the pre-reset "upgrade" status; why the account setting changed, and its
  value now (no read of it; no later audit event); the new 403 message; the Job's logs free of the fake tokens; generation itself and its
  cost; retention (the row has no `retention_expires_at`, which starts at adoption).
- **Found, for later design:** a workspace preview with no explicit value follows the account's default, and pre-flight 2 reads the
  effective value, so a flip shows only at apply. Explicit workspace values held through the account change.

### What stays
- Approval row version 10 (append-only).
- H's stored release in `cap_ops/releases/`, the Job on H, and the install's inputs unchanged (`fc9f19d6…`).
- Both previews set explicitly true at workspace level; `ai_gateway_ga_ws` left unset on purpose.
- `s6b_proof_syn_02` (two files, an active row) and `s6b_proof_syn_01` (two files, no row): synthetic and harmless. Neither has a retention
  date, so retention won't remove them; deleting them is a person's call.
- `cap_ops/changes/h-up` was deleted, read back as gone.

## Release I: the command center's plain card, resume after a refresh, and the applied prices, on harness-sandbox-test (2026-11-30; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from H to main after #299 to #303 as an upgrade alone, planned in the notebook and approved and
applied from cap-admin's Change sets page. The new command center then shows the plan in plain words, resumes the Benchmarks wizard after a
refresh without starting a second run, and reads prices from the applied inputs. No model tokens: "Start generation" was never clicked.
Scripts `~/.cap-dev/tmp/m17/release-i/ri.sh` (release H's, adapted) and `~/.cap-dev/tmp/m17/evals-perms/validate.sh`.

**The result, in one line:** the upgrade, the card, the resume and the registry passed; **a price was not shown** (this workspace has no
trial history to price from), and the deploy pages showed only the current release.

**A correction to release H's section:** its "Found, for later design" bullet says a workspace preview with no explicit value "follows the
account's default". That's an inference, not shown by the audit or the settings API. What was shown: such a preview can change under you.

### Before staging
1. **The commit:** `ad4c06c6adf6ef7f01bd8f2aca2b17bf7531a091`, main after #298 (H's evidence), #299 (Benchmarks prices and adopt paths),
   #300 (ChangeSets route tests), #301 (ChangeSets hardening, workspace deploy status, refusals, plain cards), #302 (the wizard's state kept
   across refreshes) and #303 (docs). `git diff --name-only f2fcfb3 ad4c06c` lists 36 files: `bundles/admin` 29, the kit-admin skill 3,
   `docs` 3, `README.md` 1. Nothing under `bundles/core`, `bundles/evals`, `bundles/telemetry`, `infra`, `ops`, `evals`, `config`,
   `policies` or `clients`.
2. **The predicted envelope, written before the plan ran:** core, Terraform and telemetry 0; admin 0 (the app's code changed, its
   settings didn't); evals exactly 3, the Jobs that take `--kit-commit` (`cap_harbor_codex`, `cap_harbor_regression`,
   `cap_harbor_terminus`). The eval wheel's file name is a hash of its contents, and none of its folders (`evals/harbor`, `config`,
   `bundles/core/resources`, `skills`) changed, so no other Job should move.
3. **`bundle validate --strict -t kit`, all four bundles, at that commit:** core, admin and telemetry 0 warnings; evals the scratch folder's
   own ACL warning alone. **Run after the upgrade, not before staging** (missed then); the scratch folder was deleted and read back as gone.

### Part 1: the plan, in the notebook
1. **stage:** 1094 files, MANIFEST SHA-256 and anchor `37f3ecb427ad8db09077e0e440a3162d87a90e83b55a343aeffdd415d13e4dca`, zip
   `0fad09b776eb…bd1e01` (20,758,101 bytes), byte-identical in the volume to the local build; the imported notebook identical to the
   release's `ops/bootstrap.py`. `state before`: OK (finished on H `b4f4f85f9d68`, inputs `fc9f19d69983`, last change `h-up`, pinned, the
   Job on H, no `EXTERNAL_USE_SCHEMA` holder).
2. **`prepare`** (mode set to `prepare` this time): both `store` rows DONE (the zip; the ops wheel, RECORD `1021a5201592…d8fa`), every
   pre-flight row OK or INFO, no TODO, FIX or STOP.
3. **`i-up`,** drafted by I's own `changes.py` as an upgrade alone: files `[]`, base `(b4f4f85f…, fc9f19d6…)`, tree `(37f3ecb4…, fc9f19d6…)`.
4. **The page before the reset,** read on Austin's screen: status upgrade, every button off, and "an upgrade to release 37f3ecb427ad, and
   cap-deploy-<env> runs release b4f4f85f9d68: plan it in the notebook (approve, with no word), which resets the Job to that release. Then
   approve and apply it here". (In H this went unrecorded.)
5. **`approve`, no word:** the Job reset to I; `deploy job access` OK. Plan run `86811938180566`, SUCCESS in 57 s. Envelope
   `4701943bfdb22cc903d50317d9a76569980b7abdc04b73e1116878e19f737aa6`: **exactly the prediction**, evals 3 updates (`cap_harbor_codex`,
   `cap_harbor_regression`, `cap_harbor_terminus`; 27 skip) and nothing else (core 21 skip, admin 2, Terraform 110 unchanged, telemetry 8).
   No replace, revoke, grant or access row; the card approvable, one approver.

### Part 2: approve and apply from the page
1. **The plain card,** Austin's words: "This plan lists no access changes", "This plan lists no developer-facing changes", "Based on the kit's
   access and resource rules; expand the raw envelope below to inspect every resource key."
2. **Approve:** both previews read explicitly on and the coding-agent config API answered, read just before. Approval version 11, note "plan
   run 86811938180566, approved in the command center", a WRITE by the admin in the table's history (2026-11-30T07:53:29Z).
3. **Apply,** run `664768708779963`, SUCCESS in 134 s. Checks: `job_run`, `approved_plan` 0/0/0/0/3, `external_use`, `approval` v11. core,
   admin and telemetry uploaded their files and re-planned all skip; Terraform "No changes" and "nothing to create"; evals deployed the 3 and
   re-planned all skip (30). `inputs` reused `fc9f19d6…`; the record moved to I (`applied_change: i-up`); `admin_code` SUCCEEDED
   (`admin_code_at` 07:55:49Z; the deployment 07:55:01Z).
4. **What the page showed during the apply:** "Couldn't load this — Unexpected token '<', "<!DOCTYPE "... is not valid JSON". The app's log
   says why: the apply's last step replaced the app itself (`[appkit:lifecycle] Starting graceful shutdown...` at 07:55:18Z), and the page's
   next poll of the run, `GET /api/cc/change-sets/i-up/runs/664768708779963` at 07:55:20Z, got a 502 with an 11,545-byte HTML body from the
   Apps proxy, which it read as JSON. H's second apply did the same at 05:10:04Z, unreported then. **The apply was unaffected**, and a reload
   showed "applied". The page that broke was H's app; **I's run watcher retries a 502, 503 or 504 with "App restarting, retrying…"** (#301),
   to be shown on the next upgrade. The app log's `[BUILD] [ERROR] Security scan failed: scanner run failed` is the platform's build step,
   seen on both deploys, each of which SUCCEEDED: nothing of the kit's.
5. **After:** `state upgraded` OK (on I, inputs kept, pinned, no `EXTERNAL_USE_SCHEMA` holder); `state runs` OK (the Job's direct ACL the
   owner's `IS_OWNER` and cap-admin's `CAN_MANAGE_RUN` only); `grants` OK, unchanged from G; the re-plan, run `1120676439264398`: no change
   anywhere (core 21, admin 2, Terraform 110 unchanged, telemetry 8, evals 30).

### Part 3: the command center's new pages (Austin's clicks; agy's `s6b_proof_syn_03.jsonl`, the same bytes as `_02`)
1. **Overview and Deployments: only release I showed,** not H beside it. Recorded as seen. Whether that's intended (the current install on
   those pages, the approvals `h-up` v10 and `i-up` v11 in the Changes timeline) is the command center's design to say; not checked here.
2. **Resume after a refresh: proven.** Austin uploaded the file as `s6b_proof_syn_03` (label `good`, work type `bug-fix`) and refreshed the
   page while the intake ran; it came back to the same run. Read back: **one** intake run for the id (`694794345016822`, SUCCESS, started
   08:07:50Z), so the refresh started no second one; one active `benchmark_examples` row (`claude_code`, `claude-code`, `good`, `bug-fix`,
   3 steps, `trajectory_sha256` `266f8d29…98bb8`, `created_by` the admin, `adopted_at`, `retention_expires_at`, `deleted_at` and `deleted_by`
   null); the volume's two files with neither fake token and 3 `<redacted>` markers; `_staging/` empty. `cap-benchmark-generate` has 0 runs.
3. **The cost panel: a price was not shown.** For `coding_default` it read "insufficient usage history for
   anthropic/harness_sandbox_test_catalog.cap_gateway.coding_default (0 valid non-fallback trials; need at least 3)". So the read of
   `prices.yaml` from the applied inputs (#299) is shown only indirectly: the earlier "not found at releases/config" error is gone. An
   unpriced model, `claude-opus-5-5`, read "unknown", never $0. Showing a price needs trial history, which needs model tokens and Austin's
   yes: not done. "Start generation" was never clicked.

### What the proof shows
- **The upgrade, from the page again:** the envelope matched the prediction exactly; the approval is the person's; apply held every stage to
  the envelope; the re-plan is empty; the Job's access list is unchanged.
- **The command center:** the plain card reads as designed; the wizard resumes after a refresh with no second run; the registry row is
  written; an unpriced model never reads $0.
- **Not shown:** a price estimate (no trial history); the run watcher's restart retry (I's own code wasn't serving during I's apply); H on
  the deploy pages.

### What stays
- Approval row version 11 (append-only).
- I's stored release in `cap_ops/releases/`, the Job on I, the install's inputs unchanged (`fc9f19d6…`).
- `s6b_proof_syn_03` (two files and an active row), beside `_01` and `_02`: synthetic, harmless, no retention date, so retention won't
  remove them; deleting them is a person's call.
- `cap_ops/changes/i-up` was deleted, read back as gone.

## Release J: the simpler bootstrap notebook's upgrade, the recovery notebook, cap_ops read grants and the draft Job, on harness-sandbox-test (2026-11-30; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from I to main after #304 to #310 as an upgrade alone. It is started from J's main notebook with
`mode = upgrade` and the anchor only, and approved and applied from cap-admin's Change sets page. The upgrade adds J's read grants on
`cap_ops` and takes nothing away. The recovery notebook loads J's own `ops/bootstrap.py` and shows its 11 widgets. The command center's new
draft buttons reach the new `cap-draft-change` Job. No model tokens. Script `~/.cap-dev/tmp/m17/release-j/rj.sh` (release I's `ri.sh`,
adapted: J's `upgrade` drafts and plans the change itself).

**The result, in one line:**
- **Passed:** the plan matched the prediction exactly; a re-run of the upgrade changed nothing and planned the same envelope; the apply and
  the empty re-plan; all 7 read grants added; the 11-widget recovery bar; both page checks.
- **Not captured:** the printed layout (Austin pasted the exit JSON), the row count and the recovery notebook's own lines.

### Before staging
1. **The commit:** `6516f247e31865767a797e1157f00b9080c09f5f`, main after #304 (I's evidence), #305 (PR-J1, the generator-safe integrity
   post-filter), #306 (PR-J3, jobs.yml quoting), #307 (J's notebooks), #308 (the `cap-draft-change` Job), #309 (the command center's draft
   routes and pages) and #310 (the workspace README's placeholders).
   - `git diff --name-only ad4c06c 6516f24` lists 29 files: `bundles/admin` 8, `evals/harbor` 8, `docs` 4, `ops` 3, the kit-admin
     skill 3, `bundles/evals` 1, `infra/terraform` 1 (its README) and `README.md` 1.
   - Nothing under `bundles/core`, `bundles/telemetry`, `config`, `policies`, `clients` or the top-level `skills`.
2. **The combined gate, on a clean checkout of that commit:**
   - ruff 0.15.0 clean.
   - `ops/tests` without the notebook suite: 926 passed. #307's files are unchanged on main, and its own gate ran the notebook suite's 523.
   - `evals/harbor/tests` on Harbor 0.26's venv: 1175 passed, 65 skipped.
   - The admin app: typecheck, lint, ast-grep, 268 tests, prettier and build all pass.
   - The first evals run stopped at collection: `test_from_session_verifier.py`'s coreutils probe runs `sha256sum` without catching its
     absence, and a PATH of `/usr/bin:/bin` on macOS has none. Re-run with `/usr/sbin:/sbin` added, it passed. The file is unchanged since
     #233, so this isn't the cut's.
3. **The predicted envelope, sent to the owner before staging:**
   - evals: 2 creates (`resources.jobs.cap_draft_change` and its `.permissions`), 9 updates, 21 skips, 32 in all. The 9 updates are every
     existing evals Job: the eval wheel's version is `0.1.0+<content hash>`, and #305 and #308 change files under its roots.
   - core 21 skip, admin 2 skip (the app's code goes through `admin_code`, as in I), telemetry 8 skip, Terraform 110 unchanged.
   - The plain card: 1 access change (the new Job's permissions), 0 developer-facing, 0 destructive.
4. **`rj.sh validate`** (Austin), before staging this time (I's was run after): it first checked that the validate script's cached config
   equals the applied inputs' (`fc9f19d6…`). Then `bundle validate --strict -t kit` on all four bundles: the only warning is the scratch
   folder's own ACL, on evals. The scratch folder was deleted and read back as gone.

### Part 1: the upgrade, from the main notebook
1. **`stage`** (Austin): zip `cap-kit-6516f247e318.zip`, 1102 files, anchor
   `66ff37063984180865d3934edfebfa91934eab4da212913afac25eeb3ff1c8de`. The notebooks `cap-bootstrap-6516f247e318` and
   `cap-recovery-6516f247e318` were imported to the admin's home.
2. **The reads before the upgrade** (16:05Z):
   - `imported`: both notebooks, exported again, equal the release's `ops/bootstrap.py` and `ops/recovery.py` byte for byte.
   - `state before`: OK. Finished on I (`37f3ecb427ad`), inputs `fc9f19d6…`, last change `i-up`, pinned, the Job on I,
     `admin_code_at` 07:55:49Z, no `EXTERNAL_USE_SCHEMA` holder on `cap_obs`.
   - `grants before`: no direct grant on schema `cap_ops`. cap-ci has READ_VOLUME on `releases` and `changes`, and READ_VOLUME and
     WRITE_VOLUME on `inputs`.
3. **The upgrade** (Austin, 18:21Z; quoted from the exit JSON):
   - **The bar:** Austin set 2 widgets (mode and release) and pasted 1 value (the anchor). No word was typed, and no row asked for one.
     The `stored widgets` row (INFO) took the warehouse and trace table "from the applied kit.yaml, since the widgets are empty".
   - **The rows:**
     - `store` DONE twice (the zip, the ops wheel);
     - the 7 `cap_ops` grants DONE;
     - `upgrade change` DONE ("drafted by the release's changes.py");
     - `deploy job` DONE (the Job reset to this release's spec);
     - the plan run `1069484097032965` SUCCESS in 61 s;
     - pre-flight's 16 checks all OK, except INFO for 5 and 9.
   - **The summary:** NEEDS YOU, "Plan run 1069484097032965 of up-37f3ecb427ad-66ff37063984 is ready: 11 change(s), envelope
     c9b951c45ad4."; next "Open cap-admin, check the plan, then approve and apply it there."; the link is the change's page.
   - **Not captured:** how the three lines printed above the first table, and the row count.
4. **The plan: exactly the prediction.**
   - Envelope `c9b951c45ad480364e796b3d2295d50270f946d24264ee0daaed66ee9f052b9f`.
   - evals {skip 21, update 9, create 2}:
     - created: `cap_draft_change` and `cap_draft_change.permissions`;
     - updated: `cap_benchmark_generate`, `cap_benchmark_intake`, `cap_benchmark_retention`, `cap_evals_on_change`, `cap_harbor_codex`,
       `cap_harbor_regression`, `cap_harbor_terminus`, `cap_record_trials`, `cap_session_review`.
   - core skip 21, admin skip 2, telemetry skip 8, Terraform 110 unchanged.
   - The card: approvable, no problems, one approver. Its one access entry is `create resources.jobs.cap_draft_change.permissions`, which
     holds the bundle's CAN_MANAGE for cap-ci and CAN_VIEW for cap-eval, and the Job's CAN_MANAGE_RUN for `cap-benchmark-runners-prod`. No
     delete or replace.
5. **`grants after`:** OK. All 7 lines were added, 8 privileges in all:
   - the approvers group: USE_SCHEMA on `cap_ops`, READ_VOLUME on `inputs` and `changes`;
   - cap-eval: USE_SCHEMA on `cap_ops`, READ_VOLUME on `releases` and `inputs`, READ_VOLUME and WRITE_VOLUME on `changes`.

   cap-ci's grants are unchanged. Nothing was taken away and nothing else was added.
6. **The upgrade run again** (Austin, 18:34Z):
   - `store` ALREADY twice, all 7 grants ALREADY, `upgrade change` ALREADY ("the inputs unchanged");
   - `deploy job` DONE (reset again);
   - plan run `257437234767142` SUCCESS in 55 s, **the same envelope** `c9b951c45ad4…`;
   - NEEDS YOU for that plan run.

   That makes a re-run idempotent; this plan run is the one approved.

### Part 2: the recovery notebook
Austin ran `cap-recovery-6516f247e318`: a first Run all, then release and catalog set and mode left at `check`, then Run all again.
Before approving, he said: "recovery notebook only shows 11 now". The bar holds all 11 widgets. Its printed lines and its `notebook`
row weren't captured.

### Part 3: approve and apply from the page, then the checks
1. **Approve:** version 12, note "plan run 257437234767142, approved in the command center", a WRITE by the admin in the table's history
   (18:38:21Z; it counts for 24 hours).
2. **Apply**, run `1112830669161980`, SUCCESS in 142 s (18:38:29Z to 18:40:51Z).
   - The checks: `job_run`, `approved_plan` (that plan run, changes 0/0/0/0/11), `external_use`, `approval` v12.
   - core, admin and telemetry uploaded their files and re-planned all skip. Terraform had "No changes" and "nothing to create". evals
     deployed {skip 21, update 9, create 2} and re-planned skip 32.
   - `inputs` reused `fc9f19d6…`. The record moved to J (`applied_change: up-37f3ecb427ad-66ff37063984`). `admin_code` SUCCEEDED
     (`admin_code_at` 18:40:46Z).
3. **After:**
   - `state upgraded` OK: on J, the inputs kept, still pinned, the Job on J, `admin_code_at` later than before (07:55:49Z, then
     18:40:46Z).
   - The re-plan, run `765927060208817`: no change anywhere (core 21, admin 2, Terraform 110 unchanged, telemetry 8, evals 32).
   - `state runs` OK: the Job's direct access list is the admin's `IS_OWNER` and cap-admin's `CAN_MANAGE_RUN` only.
   - `author`: the approval row as above, written by the admin.
4. **The page checks** (Austin, after the apply: "yes to both bullets"):
   - **The draft buttons reach the new Job:** neither Benchmarks Step 5's Draft nor Evals' Promote Baseline says "not set up in this
     release yet".
   - **The run watcher through the app's restart:** the Change sets page followed the apply through the restart at `admin_code` to
     SUCCESS, with no refresh and no "Unexpected token" (H's page showed that error during H's second apply and I's apply). This is
     I's retry (#301), shown for the first time.

### PR-J1's Sandbox proof (#305, in this cut)
The generator-safe integrity post-filter in `benchmark_gen.py` was proved in a Databricks Sandbox before this release, with zero model
tokens: [pr-j1-sandbox-proof.md](pr-j1-sandbox-proof.md).
- A legitimate generator's two grader events are exempt, so the verdict is clean, and in the Sandbox nop scores 0 and oracle 1.
- A hostile generator's trajectory is refused (`rejected_gen_integrity`, verdict `hack`, three rules).

### What the proof shows
- **The upgrade from J's main notebook:** 2 widgets set and 1 value pasted, with no word typed. The stored warehouse and trace table came
  from the applied inputs. The notebook drafted and planned the change, and a re-run changed nothing and planned the same envelope.
- **The plan:** the envelope matched the prediction made from the merged commit, entry for entry. The card showed its one access change.
  The apply held every stage to it, the re-plan is empty, and the Job's access list is unchanged.
- **J's grants:** all 7 read grants added, none taken away.
- **The recovery notebook:** 11 widgets after one Run all with release and catalog set.
- **The command center:** the draft buttons reach `cap-draft-change`, and the run watcher survives the app's own restart.
- **Not shown:**
  - the printed layout and the row count;
  - a `cap-draft-change` run (page check only; no draft was started);
  - the removal cell on a real bar (the optional `legacy` step wasn't run, and I's notebook is untouched).

### What stays
- Approval row version 12 (append-only).
- J's stored release in `cap_ops/releases/`, the Job on J, the install's inputs unchanged (`fc9f19d6…`).
- The 7 read grants on `cap_ops` (add-only: the notebook never revokes them).
- The `cap-draft-change` Job and its access list.
- Both notebooks in the admin's home.
- `cap_ops/changes/up-37f3ecb427ad-66ff37063984` was deleted, read back as gone.

## Release K: the kit assistant, its model service, sessions table and row filter, and one manifest replace the prediction missed, on harness-sandbox-test (2026-11-30; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from J to main after #311 to #315 as an upgrade alone, started from the main notebook with
`mode = upgrade` and the anchor only, and approved and applied from cap-admin's Change sets page. The upgrade adds the `cap_assistant`
model service and schema, the sessions table with its owner-only row filter, and the grants that let only the approvers group use them.
The new Assistant drawer then answers through `cap_gateway.cap_assistant` and keeps its session under the row filter. Script
`~/.cap-dev/tmp/m17/release-k/rk.sh` (release J's `rj.sh`, adapted; the assistant's live checks are the senior session's plan).

**The result, in one line:**
- **Passed:** the plan matched the prediction on every entry but one; the apply and the empty re-plan; the grants and the table's
  attachment; the assistant's first chat, a reload, deleting conversations, and a refusal of a draft with no eligible target; the row
  filter's logic and a same-principal round trip.
- **Not shown:** the click-to-confirm Draft card live (no eligible target), and a live second approver.

**A correction to the prediction:** it listed 20 changes and 0 destructive. The plan had 21 and one replace, below.

### Before staging
1. **The commit:** `099b8f9cc25139c50b6a883de18d9fdee88ccda1`, main after #311 (J's evidence), #312 (PR-7a: the model service, schema,
   sessions table, row filter and kill switch), #313 (PR-7b: the assistant's runtime, loopback broker and session and confirm stores),
   #314 (PR-8: read tools, subagents and draft proposals) and #315 (PR-9: the stream routes and the drawer). The owner checked that its
   tree is exactly the reviewed PR-7a plus the reviewed stack top.
2. **The combined gate, on a clean checkout of that commit** (no hosted CI):
   - ruff 0.15.0 clean;
   - `ops/tests` without the notebook suite: 930 passed;
   - `test_bootstrap.py` on Python 3.10: 523 passed in six chunks (K changes `KIT_SCHEMAS`);
   - `evals/harbor/tests`: 1175 passed, 65 skipped;
   - the admin app: install, typecheck, lint, ast-grep, tests (22 files, 331), prettier and build all pass;
   - the tree didn't change during the gate.
3. **The predicted envelope, sent to the owner before staging and agreeing with the senior session's on every count it made:**
   - core {create 2, skip 21}: `resources.model_services.cap_assistant` (access) and `resources.schemas.cap_assistant_schema`;
   - admin {skip 2}, telemetry {skip 8};
   - Terraform {create 8, 110 unchanged}: 5 grants (all access, `gateway_approvers["cap-approvers-…-prod"]` included, since prod's
     `model_service_users` holds the admin user and not the group), the sessions table, and the two `restful_operation`s (the filter
     function and the row filter; not access);
   - evals {update 10, skip 22}: every Job, because the eval wheel hashes `bundles/core/resources`, which K changes;
   - in all 20 changes, 6 access, 0 destructive.
4. **`rk.sh validate`** (Austin), before staging: the cached config equals the applied inputs' (`fc9f19d6…`); all four bundles validate
   with only the scratch folder's own ACL warning, on evals; the scratch folder was deleted and read back as gone.

### Part 1: the upgrade, from the main notebook
1. **`stage`** (Austin): zip `cap-kit-099b8f9cc251.zip`, 1125 files, anchor
   `0f5d23060dc4c6ae7044519f160cea7de7595417a82ad2947f4ac97214223c83`; both notebooks imported.
2. **The reads before the upgrade:** `imported` OK for both notebooks, byte for byte; `state before` OK (finished on J `66ff37063984`,
   inputs `fc9f19d6…`, last change `up-37f3ecb427ad-66ff37063984`, pinned, the Job on J, `admin_code_at` 18:40:46Z, no
   `EXTERNAL_USE_SCHEMA` holder); `grants before` saved (J's grants on `cap_ops` and its volumes).
3. **The upgrade** (Austin; quoted from the exit JSON):
   - mode `upgrade` and the anchor, two widgets set and one value pasted, no word. The `stored widgets` row took the warehouse and trace
     table from the applied `kit.yaml`.
   - `store` DONE twice; all 7 `cap_ops` grants ALREADY (K adds none); `upgrade change` DONE; `deploy job` DONE (reset to this
     release's spec); plan run `992415234578295` SUCCESS in 62 s; pre-flight's 16 checks OK except INFO for 5 and 9.
   - The summary: NEEDS YOU, "Plan run 992415234578295 of up-66ff37063984-0f5d23060dc4 is ready: 21 change(s), envelope 4d03e6ce24f4.".
   - **Not captured:** the printed lines and the row count (the exit JSON was pasted, not the printed output).
4. **The plan, against the prediction.** Envelope `4d03e6ce24f443e2ffac5a3a1b1f9f31adedd4ca207e52f405543e66ce68bd25`, approvable, no
   problems:
   - core {skip 21, create 2}, admin {skip 2}, telemetry {skip 8}, evals {skip 22, update 10}, all as predicted;
   - Terraform {create 8, **replace 1**, 109 unchanged}: the 8 creates and 5 access entries as predicted, **and
     `replace databricks_file.change_manifest`, which wasn't predicted**. So 21 changes, 6 access and 1 in the card's "deletes and replaces".
5. **The miss, and why it's harmless.**
   - `clients.tf` lists `bundles/core/resources/model_services*.yml` among the change manifest's inputs and names the file by the
     content's hash. K adds `cap_assistant` to `model_services.yml`, so a new manifest file replaces the old one. It's by design, and the
     same replace was recorded when `coding_fast`'s fallback changed (`m17-fast-fallback.md`).
   - A new manifest is what starts the after-change eval (`cap-evals-on-change`), and its trigger is `PAUSED` in prod, read from the
     deployed Job. So it started no eval and spent no tokens.
   - **The prediction's lesson, for the next release:** whenever `bundles/core/resources/model_services*.yml` changes, check `clients.tf`'s
     `trial_inputs`, because the Terraform stage then replaces the manifest.
6. **`grants after`:** `cap_ops`'s grants exactly as before, nothing added or taken away.

### Part 2: approve and apply from the page, then the checks
1. **Approve:** version 13, note "plan run 992415234578295, approved in the command center", a WRITE by the admin in the table's
   history (20:10:52Z).
2. **Apply,** run `1064412066117610`, SUCCESS in 194 s (20:11:01Z to 20:14:14Z):
   - `approved_plan` is that plan run, changes 2/0/9/0/10 (core, admin, Terraform, telemetry, evals);
   - core created the two and re-planned all skip; Terraform applied {create 8, replace 1} and its final plan read "No changes";
   - evals deployed {update 10} and re-planned skip 32; inputs reused `fc9f19d6…`; `admin_code` SUCCEEDED (`admin_code_at` 20:14:10Z).
3. **After:**
   - `state upgraded` OK: on K, `up-66ff37063984-0f5d23060dc4` applied, the inputs kept, still pinned, the Job on K, `admin_code_at`
     later than 18:40:46Z.
   - The re-plan, run `432978071124202`: no change anywhere (core 23, admin 2, Terraform 118 unchanged, telemetry 8, evals 32). That's
     no drift on either `restful_operation`: the "empty second plan".
   - `state runs` OK: the Job's direct access list is the admin's `IS_OWNER` and cap-admin's `CAN_MANAGE_RUN` only.
   - `assistant` OK (read-only): the sessions table's row filter is `…cap_assistant.assistant_session_owner_only`, row tracking is on, with
     no log-retention override; the approvers group holds SELECT and MODIFY on the table and EXECUTE on `cap_gateway.cap_assistant`; no
     eval, trial, probe or app service principal can call the service or read or write the table. **A correction to my own check:**
     it first stopped on cap-admin's service principal holding READ_METADATA on the service. That is inherited from the existing grant on
     `cap_gateway` (`command_center.tf`, so the app can list services and their grants) and isn't access, so the check now forbids
     EXECUTE, ALL_PRIVILEGES and MANAGE on the service, and SELECT, MODIFY, ALL_PRIVILEGES and MANAGE on the table.
   - `author`: the approval row above, written by the admin.

### Part 3: the assistant, live (Austin in cap-admin; model tokens: two turns, five gateway requests, cost unknown)
1. **The first chat:** the drawer opened and one turn ran through `cap_gateway.cap_assistant`. It made one tool call, `get_install_status`,
   a read, in 1323 ms. The answer was accurate: release `0f5d23060dc4…`, applied change `up-66ff37063984-0f5d23060dc4` applied at
   20:12:58Z, admin code at 20:14:10Z, inputs `fc9f19d6…`, 13 approvals with the newest five listed, "consistent with the approval record".
   - **The footer:** "in 4 · cache write 8,787 · cache read 5,888 · out 662", "cost unknown", "Prompts and replies are recorded in your
     workspace's unified trace table", "9 turns left / min". "cost unknown" is the allowed reading when the gateway echoes the 3-part
     service name; it didn't read $0 with tokens above 0.
   - **The saved row agrees with the footer:** the session's row in `assistant_sessions_v1` holds 4 input, 5,888 cache-read and 662 output
     tokens.
   - **So does the gateway's own usage table** (`system.ai_gateway.usage`, counts and tokens only, no content), which received the
     requests by 20:48Z: this turn is two requests to `cap_gateway.cap_assistant` (`claude-sonnet-5-5`, status 200, requester type
     USER, the admin's), at 20:21:21Z and 20:21:24Z. Their input is 5,890 + 8,789 = 14,679, which is the footer's 4 + 8,787 cache write +
     5,888 cache read; their output is 38 + 624 = 662, the footer's. The usage table records `claude-sonnet-5-5` as the destination
     model; the footer's cost still read "cost unknown", and why is the footer's own logic, not checked here.
2. **A resumed session:** after a reload, the conversation loaded from the dropdown.
3. **A turn that needed a draft declined, correctly** (a second model turn: three requests, 25,965 input and 1,049 output tokens, at
   20:25:09Z, 20:25:13Z and 20:25:15Z, so five requests, 40,644 input and 1,711 output in all, every one status 200 and the admin's).
   No run qualified: `job-788869118081295` is incomplete and `job-337034073299341`
   has no baseline. So no Draft card was shown, and `cap-draft-change` has had **0 runs in all**, read afterwards: none started during
   the turn.
4. **Delete conversation,** the app's own delete, by the admin, on both sessions the step made:
   - The table's history shows two saves (20:21:32Z, the first chat, and 20:25:23Z), then a DELETE at 20:35:43Z (version 3) that removed
     the second. The first chat's row (`sess-55ac12d6…`, created 20:21:18Z) was still there.
   - After Austin checked the dropdown, a second DELETE committed at 20:41:41Z (version 6). The first chat's row now reads 0, and the
     admin has no saved session left (`assistant_sessions_v1`, as the row filter shows it).
   - Austin: "it's not there, it does take awhile to load and delete to process but it all works". The delay is **observed, not
     measured**: the table's history gives when each DELETE committed, not when it was clicked.
5. **The row filter, in three parts** (no row was ever written under another `owner_user`, since a filtered DELETE couldn't remove it):
   1. **Attachment:** the table's `row_filter` is the kit's function (`assistant` above).
   2. **Logic:** one SELECT as the admin, who may execute the function, with no table write: `…assistant_session_owner_only(current_user())`
      returned `true` and `…('not-a-user@example.invalid')` returned `false`.
   3. **A same-principal round trip,** on the admin's own scratch row, with the assistant store's own statements: the `MERGE` inserted
      one row; the read, with `_metadata.row_commit_version` joined to `DESCRIBE HISTORY`, returned it with the admin as the commit's
      author (version 4); the `DELETE` removed it and a read-back counted 0 (versions 4 and 5 in the table's history).

   **Recorded as:** "logic plus attachment proven; a live second approver not shown". The tests that pin it: `kit.tftest.hcl`'s
   `assistant_resources_plan_with_mandatory_row_filter_and_isolated_grants`, `assistant_gateway_grant_skips_overlap_with_model_service_users`
   and `assistant_kill_switch_drops_execute_grant_alone`, and `server/assistant/sessions.test.ts`.
6. **Not run:** the optional read as cap-ci (no yes was given) and the live kill switch (pinned by tests; a live run costs a change, an
   apply and a restore).

### Found live, handed to Release L
- **`get_gate_verdict` fails on real tables.** It reads `rules_triggered`, and its trials query names `task`, `status`, `duration_sec`
  and `harness_error`, none of which exist. It passed its unit tests against a fake.
- **The card counts `cap_assistant` as developer-facing.** `plain-card.ts` puts every `resources.model_services.*` in "Developer config,
  models & gateway", so "This plan lists no developer-facing changes" didn't show, though the service is admin-only and never in
  `coding-agent-config.json`. Expected for K; a small follow-up for the card's rule.
- **The click-to-confirm Draft card was not shown live:** no eligible target exists on this install. It's to be proved in L with a real
  target.

### What the proof shows
- **The upgrade from the main notebook,** with two widgets set and one value pasted, no word typed; the plan held to the prediction on
  every entry but one, and that one is explained and harmless; the apply held every stage to it; the re-plan is empty, with no drift on
  the row filter.
- **The assistant's data path:** a real chat through the admin-only model service, saved under an owner-only row filter, read back and
  deleted; only the approvers group can reach either.
- **Not shown:**
  - the click-to-confirm Draft card live;
  - a live second approver (cross-user isolation rests on the filter's logic, its attachment and the unit tests);
  - the notebook's printed layout and row count.

### What stays
- Approval row version 13 (append-only).
- K's stored release in `cap_ops/releases/`, the Job on K, the install's inputs unchanged (`fc9f19d6…`).
- The `cap_assistant` model service and schema, the sessions table, its row filter function and the five grants.
- No saved session: both chats were deleted from the drawer. The table, its row filter and its grants stay.
- The new change manifest on the clients volume (the old one was replaced).
- `cap_ops/changes/up-66ff37063984-0f5d23060dc4` was deleted, read back as gone.

## Release L: Value first, the change link, named metrics, Parts & access and app speed, the upgrade applied from the page, and two defects the click-through found, on harness-sandbox-test (2026-12-02; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from K to main after #325 as an upgrade alone, started from the main notebook with
`mode = upgrade` and the anchor only, and approved and applied from cap-admin's Change sets page. L makes Value the command center's
first page, links every apply row to its change set (`ci_runs.change_id`) and an approval to the eval run it relied on, adds named
metrics to the Benchmarks wizard, Parts & access, the eval-launch broker (off by default), Codex's per-environment allowlist,
`command_center_group`, the nightly drift check (shipped paused) and the app-speed changes. The plan is read against a prediction
the owner signed off before approve. Script `~/.cap-dev/tmp/m17/release-l/rl.sh` (release K's `rk.sh`, adapted).

**The result, in one line:**
- **Passed:** the plan matched the prediction on every create, update and access entry, and its three unpredicted drift notes are explained
  and harmless; the apply, the empty re-plan with no drift notes, and five deploy-history rows that each name the upgrade's change.
- **Found live:** two defects the gates missed, `eval_run_metrics.obo.sql`'s `PARSE_SYNTAX_ERROR` and Skills' "parent is required". Both
  are fixed in Release M, and a query check now runs before approve.
- **Not shown:** the seed and every token-spending step of the proof (no eval run, benchmark generation or assistant turn), and no change
  set after the upgrade.

### Before staging
1. **The commit:** `62c5e41ffb9b6cb1e42ef410f973b2c35afe9e75`, PR #325's merge commit (merged 07:12:15Z, parents `82e56c42` and
   `9886e452`). It's a merge commit and not a squash, so every reviewed head's SHA stays reachable from main. The owner and M17 each
   checked that its tree equals `9886e452^{tree}`, so the gate below stands for the cut.
2. **The local gate, on `9886e452`** (hosted Actions were unavailable on billing, and Austin's rule for the day was "just use local
   gates"):
   - ruff 0.15.0 clean;
   - `kit.tftest` 79/79, `env_kit` (dev) 1/1, bundle-vars 31/31, client-files 15/15. The gate script's own Terraform step didn't run
     (zsh doesn't word-split an `env -i` held in a variable), so all four were rerun by hand at 06:38Z with an explicit `env -i`;
   - the admin app: typecheck, ast-grep, format and build pass; vitest 852/852; lint 0 errors (the base's 3 warnings);
   - `ops/tests` on Python 3.12 in 15 chunks: 1767 passed, none failed;
   - `test_bootstrap.py` on Python 3.10: 543/543;
   - `evals/harbor/tests`: 1416 passed, 65 skipped (Linux only), none failed;
   - the tree equalled the gated patch at the end.
3. **A pre-cut check of cc-group's explicit `admins` entry** (06:40Z, with Austin's yes; the owner's throwaway app and warehouse
   `cap-probe-acl-064008`, both deleted and read back as gone): `Permissions.Set` accepted `admins` `CAN_USE` on both. The re-read
   returns `admins` `CAN_USE` direct plus `CAN_MANAGE` inherited, and the CLI direct engine's read skips inherited entries, so state
   equals config and the re-plan stays clean. L shipped cc-group's default as is.
4. **Austin's decisions** (06:36Z): "1a, approved budget, tag name v0.0.1".
   - **1a:** `coding_default` goes back to the repository's routing at the apply, undoing the 2026-12-01 switch to Opus 5.5 made on the
     gateway directly. A change set can't keep Opus there, because the overlay refuses to redefine the kit's own services. A
     `coding_opus` service for him alone was to follow by a change set.
   - The seed budget, about $10, was approved one step at a time. None of it was spent (Part 3).
5. **The predicted envelope**, sent to the owner before staging and re-derived for each merged head:
   - core: `update coding_default` (the revert) and `update cap_evals_warehouse.permissions` (cc-group's explicit `admins` entry; effective
     access unchanged);
   - admin: `update cap_admin` (new `config.env` with the launch flag and caps) and its permissions. That includes removing `account users`
     `CAN_USE`, which was on the app as a direct entry but in no bundle (red on the card, for Austin to confirm). Because `config.env`
     changes, the admin stage redeploys the app, so L's code goes live there, and `admin_code` confirms it;
   - Terraform: creates `databricks_sql_table.app_actions` (`cap_obs.app_actions_v1`) and its grant, the app's two skills-schema grants,
     `harbor_gate_results_approvers[0]` and Codex's `policies/codex/prod/requirements.toml`; updates `ci_runs` (the new last column
     `change_id`, in place, never a replace), the `gateway_requests` view and `install.sh`;
   - telemetry: creates the Genie space "[cap] Value: what improved" and its `CAN_RUN` entry;
   - evals: every Job updates, credited to the eval wheel's hash of `evals/harbor`, plus one `CAN_MANAGE_RUN` for
     `cap-benchmark-runners-prod` on `cap_harbor_regression` and `cap_harbor_codex` each. (Release M's plan showed that the three Harbor Jobs
     also move with `kit_commit` on every upgrade: see Release M.)
   - **Anything else, a replace or an unpredicted access entry, was a stop.**
6. **`rl.sh validate`** (Austin), before staging: the cached config equals the applied inputs' (`fc9f19d6…`); the telemetry bundle's log
   reads rc 0 (07:13:16Z).

### Part 1: the upgrade, from the main notebook
1. **`stage`** (Austin, 07:14Z): `cap-kit-62c5e41ffb9b.zip`, 1267 files (cap-deploy's `release` step), anchor
   `9bb75c69d0181112fb78619b2225d2a86a23de495b2b01598013464079a821e6`; `grants before` saved at 07:14:53Z.
2. **The upgrade** (Austin, `mode` `upgrade` and the anchor): change `up-0f5d23060dc4-9bb75c69d018`, base
   `(0f5d23060dc4…, fc9f19d6…)`, tree `(9bb75c69d018…, fc9f19d6…)`, files `[]`, "upgrade only: no input changes"; plan run
   `1116917123391311`, SUCCESS in 80 s (07:18:04Z to 07:19:24Z).
3. **The plan, against the prediction.** Envelope `4ffb423c7bb030b596a0b6cfa7c8de5493ec2662f8857a27aef4400bc6d370ea`, approvable, no
   problems, 28 changes, nothing destructive:
   - core {update 2, skip 21}, admin {update 2}, Terraform {create 6, update 3, 115 unchanged}, telemetry {create 2, skip 8}, evals
     {update 13, skip 19}: the 10 Jobs, the two Job permissions and the evals dashboard (which L itself changed, in `05129e02` and
     `5ad45090`). Every name matched the prediction, read from the run's output by the owner;
   - the red access entries: core's two, admin's permissions, Terraform's 4 grant creates, the Genie `CAN_RUN` and the two Job
     permissions, all predicted.
4. **The drift notes the card showed** ("This undoes a change made outside the kit…"):
   - **core, predicted (decision 1a):** `coding_default`'s routing, live `system.ai.databricks-claude-opus-5-5` back to the repository's
     `claude-sonnet-5-5`, its traffic split, and its fallback back to `claude-sonnet-5`.
   - **admin, `account users` `CAN_USE`, predicted:** the direct entry is removed.
   - **admin, the admin's own direct entry on cap-admin, `CAN_MANAGE` to `CAN_USE`. Not predicted, and harmless:** the admin keeps
     `CAN_MANAGE`, inherited as a workspace admin.
   - **admin, `config.env`. Not predicted, and harmless:** cap-ci last updated the app at K's apply (2026-11-30 20:12:59Z), and the Apps API
     never returns `env`, so the note is how the live value reads, not an outside change.
   - **evals, the dashboard's `serialized_dashboard` hash. Not predicted:** a save in the UI or Lakeview's normalization; the apply sets
     L's dashboard either way.
   - **The test both last notes set for the re-plan:** if `config.env` or the dashboard planned an update again after the apply, that would
     be perpetual drift. It didn't (Part 2).

### Part 2: approve and apply from the page, then the checks
1. **Approve:** version 14, approved 07:24:06Z, expiring 24 h later, by the admin. The eval-run field was left empty, since no eval measured
   L.
2. **Apply,** run `1025547682667610`, SUCCESS in 292 s (07:24:17Z to 07:29:10Z):
   - `approved_plan` is that plan run, changes 2/2/9/2/13 (core, admin, Terraform, telemetry, evals);
   - no `EXTERNAL_USE_SCHEMA` holder on `cap_obs`;
   - core deployed and re-planned skip 23; admin deployed (the app's redeploy, about 96 s of the run) and re-planned skip 2; Terraform
     applied {create 6, update 3}, with no retry step, and its final plan read "No changes"; telemetry deployed and re-planned skip 10;
     evals deployed and re-planned skip 32;
   - inputs reused `fc9f19d6…`; `admin_code` SUCCEEDED with the source the bundle's own (`admin_code_at` 07:29:02Z); 5 deploy-history rows
     written.
3. **After:**
   - **`state upgraded`** (07:32Z): on L, `up-0f5d23060dc4-9bb75c69d018` applied at 07:27:30Z, `admin_code_at` 07:29:02Z (K's was
     2026-11-30 20:14:10Z), inputs `fc9f19d6…` kept. The app's active deployment changed from K's (created 2026-11-30 20:12:59Z) to a new
     SUCCEEDED one created 07:27:31Z, from the bundle's source.
   - **The re-plan,** run `201286321894460` (07:32:19Z to 07:33:18Z): core skip 23, admin skip 2, Terraform "No changes" (124 unchanged),
     telemetry skip 10, evals skip 32, and **no drift notes**. So `config.env` and the dashboard don't drift for ever: the "empty second
     plan".
   - **The deploy history:** 5 `cap_obs.ci_runs` rows for the apply run, `workflow` `cap-deploy`, `event` `workflow_dispatch`, `ref`
     `release 9bb75c69d018`, conclusion success, and **`change_id` `up-0f5d23060dc4-9bb75c69d018` on all five**. The counts equal the
     envelope's: core change 2, admin change 2, Terraform add 6 and change 3, telemetry add 2, evals change 13. That's the change link,
     live.
   - **A correction to the helper:** the first `output … noop` read stopped, because it was given the apply's run id where `noop` needs the
     re-plan's. `rl.sh replan` now prints the exact `output <its own run id> noop` line, and `output … noop` refuses a run whose `mode`
     isn't `plan`, with the right command. Both were tested on these runs: the apply's id is refused, and the re-plan's reads "OK: no change
     anywhere".

### Part 3: the click-through (Austin in cap-admin; 0 model tokens)
1. **Two defects, both missed by the gates:**
   - **Value → Your metrics failed with `PARSE_SYNTAX_ERROR`.** `eval_run_metrics.obo.sql` put its `LATERAL VIEW` before its joins. The
     owner ran the reordered query on the warehouse (EXPLAIN and a real run).
   - **Parts & access → Skills failed with "parent is required".** `server/parts.ts:1066` sent `catalog_name` and `schema_name`, and the API
     wants `parent=schemas/<catalog>.<schema>`. The app's test mocks matched the wrong shape.
   - Both went into Release M1, which also removes Value's "Explore in Genie" button at Austin's request.
2. **What the gates now add, from those misses:** an `EXPLAIN` of every new or changed `.obo.sql` on the kit warehouse, before approve
   (`rl.sh validate` ends with it; `rl.sh explain <commit> pre|post`). A parse error or any other failure is a stop. A table or column the
   release itself adds is "needs the apply" before the apply, and a stop after it.
   - The sweep supplies `:workspaceId` as AppKit does (`dist/plugins/analytics/query.js:13-15`). The owner's first sweep had reported it
     unbound in `eval_runs.obo.sql`.
   - Proved on L's own cut: 29 of 30 queries ok, and `eval_run_metrics` a stop with `PARSE_SYNTAX_ERROR near 'INNER'`.
   - **What it can't see:** what the app sends to a REST API. So an app test must assert the real request shape, and Release M's Skills test
     does (`parent` required, `catalog_name` and `schema_name` refused).
3. **Not run:** the seed and every token step of the proof:
   - **No eval run:** `cap-harbor-regression`'s newest runs are the two smoke runs of 2026-11-28.
   - **No benchmark generation:** `cap-benchmark-generate` has 0 runs.
   - **No assistant turn:** no request to `cap_gateway.cap_assistant` in the gateway's usage table from 07:25Z to 14:58Z.
   - **No change set after the upgrade:** the applied inputs stayed `fc9f19d6…` until Release M's apply. So there was no kill and restore,
     no access edit, no `coding_opus` and no skill published to Unity Catalog.
   - **Who else may open cap-admin** (after `account users` was removed) wasn't settled in L. Release M's plan at 14:32Z shows no admin drift,
     so the entry wasn't re-added by hand either.
4. **Not captured:** the notebook's printed output; the `imported`, `state before`, `grants after`, `state runs` and `assistant` outputs (the
   owner called the post-apply reads "clean"); the core, admin and evals validate results before staging (their logs on disk are from a
   later rerun at 07:23Z, whose evals log holds only its header); and which click-through rows besides the two defects Austin read.

### What the proof shows
- **The upgrade from the main notebook:** the plan matched a prediction re-derived for every merged head, with three drift notes explained;
  the apply held every stage to it, and the re-plan is empty with no drift notes.
- **The change link, live:** every apply row in the deploy history names its change set.
- **Not shown:** the seed and every token step (eval launch, generation and named metrics, the assistant), kill and restore live, Measure it
  first, the drift check's run, and a skill published to Unity Catalog.

### What stays
- Approval row version 14 (append-only).
- L's stored release in `cap_ops/releases/`, and the install's inputs unchanged (`fc9f19d6…`).
- `cap_obs.app_actions_v1` and its grant, the app's two skills-schema grants, the approvers' `SELECT` on `harbor_gate_results`, Codex's
  `prod/requirements.toml`, `ci_runs.change_id`, and the Genie space "[cap] Value: what improved".
- `coding_default` back on the repository's routing (Sonnet 5.5, fallback Sonnet 5), and cap-admin without the `account users` entry.

## Release M: L's two defects fixed, change-set help, a tidier Parts & access and Fleet's live view, and a `kit_commit` update the prediction missed, on harness-sandbox-test (2026-12-02; the owner's plan, Austin's notebook runs and clicks)
**Claim, as it runs:** the install moves from L to main after #326 as an upgrade alone, the same loop as L. M is app code only:
- **M1:** L's two defects fixed, Value's "Explore in Genie" removed, a "How a change set works" panel with a "What happens next" line per
  state, and "Ask the assistant to explain this", with the assistant reading a change set's plan from its plan run's card.
- **M2:** model access and rate limits moved under Harnesses & policy, the Models table's Actions column kept visible, and Fleet's "Active in
  the last hour (as of ~25 min ago)" section.

M1 alone (`96c88558`) was gated as the fallback. Austin cut the full M. Scripts `~/.cap-dev/tmp/m17/release-m/rl-m.sh` (L's `rl.sh`,
retargeted to L as the installed release) and `~/.cap-dev/tmp/m17/ship/release-m.sh`.

**The result, in one line:**
- **Passed:** the local gate on the exact head; every query parses and resolves before and after the apply; the plan, with one correction to
  the prediction below; the apply and the empty re-plan; five deploy-history rows naming the change; and Austin's click-through, "Click
  through all green". Then the tag `v0.0.1`.
- **Not shown:** the one token step (the assistant explaining a plan), and the release page, since the release workflow is blocked on
  billing.

**A correction to the prediction:** it said every stage plans 0. Evals planned 3 updates, below.

### Before staging
1. **The commit:** `4f55259cda3a0c376f352998e8fe26abbeed82f3`, PR #326's merge commit (merged 14:09:12Z, parents `62c5e41f` and
   `9987eeb0`). Its tree equals the gated `9987eeb0^{tree}`.
2. **The local gate, on both candidates** (hosted Actions still unavailable; the same gate as L's, with an envelope-path diff and the
   EXPLAIN sweep added):

   | | M-full `9987eeb0` (the cut) | M1 `96c88558` (the fallback) |
   |---|---|---|
   | ruff; `kit.tftest`, `env_kit`, bundle-vars, client-files | clean; 79, 1, 31, 15 passed | clean; 79, 1, 31, 15 passed |
   | the app: typecheck, lint, ast-grep, format, build | pass (lint: the base's 3 warnings) | pass (the same) |
   | the app's tests | 874/874 | 869/869 |
   | `ops/tests` on 3.12; `test_bootstrap.py` on 3.10 | 1767; 543 | 1767; 543 |
   | `evals/harbor/tests` | 1416 passed, 65 skipped | 1416 passed, 65 skipped |
   | envelope paths changed since L's cut | none | none |
   | EXPLAIN of new or changed queries | `eval_run_metrics`, `fleet_active_1h`: ok | `eval_run_metrics`: ok |
   | the tree against the frozen patch | equal | equal |

   - **The envelope-path diff:** `git diff --stat 62c5e41f <head>` over every bundle's `databricks.yml` and resources, `infra`, `config`,
     `clients`, `policies`, `skills`, `evals/harbor`, and the app's `package.json` and `app.yml`.
   - **The full EXPLAIN sweep of the cut's tree** against the live schema, before the apply: 31 of 31 parse and resolve.
3. **The prediction, sent before staging:** an upgrade alone, app code only, so every stage plans 0 and Terraform says "No changes". The
   app's code goes live at `admin_code`, since nothing in `app.yml` or `databricks.yml` changes. **It was wrong on evals** (Part 1).
4. **`rl-m.sh validate`** (Austin, 14:10Z): core, admin and telemetry rc 0. Evals' only warning is the scratch folder's own ACL ("workspace
   folder has permissions not configured in bundle", which strict mode counts as an error), as in K.

### Part 1: the upgrade, from the main notebook
1. **`stage`** (Austin, 14:11Z): `cap-kit-4f55259cda3a.zip`, 1268 files (cap-deploy's `release` step), anchor
   `0da5a43be29c09df2abbbcb3a55f24bb153d619d972b035ced703088a4beefa3`; `grants before` saved at 14:11:44Z.
2. **The upgrade** (Austin, `mode` `upgrade` and the anchor): change `up-9bb75c69d018-0da5a43be29c`, files `[]`, "upgrade only: no input
   changes"; plan run `335774684076782`, SUCCESS in 58 s (14:32:41Z to 14:33:39Z).
3. **The plan.** Envelope `acc143d5ae89c71ac27e12105ecb929335d99a4000d178626f7ebdc5d42ada48`, approvable, no problems, no drift notes:
   - core {skip 23}, admin {skip 2}, Terraform "No changes" (124 unchanged), telemetry {skip 10};
   - **evals {update 3, skip 29}:** `cap_harbor_codex`, `cap_harbor_regression` and `cap_harbor_terminus`; no access entry, no delete or
     replace.
4. **The miss, and why it's harmless.**
   - In the owner's words: "the L plan's evals updates, and M's three, come from `kit_commit`; the prediction rule is in
     `upgrade-plan-always-moves-kit-commit`".
   - The three Jobs pass `--kit-commit ${var.kit_commit}` (`bundles/evals/resources/jobs.yml:217-218, 498-499, 657-658`), and cap-deploy
     sets that variable to the release's commit (`bundles/evals/databricks.yml:60-64`; `deploy.py:559`, `-var=kit_commit={commit}`). The
     commit is new on every upgrade between two commits, so the three Jobs update every time.
   - It's a parameter value that each trial records (`harbor_trials.kit_commit`), not a resource or access change. L's evals updates were
     this plus the eval wheel's hash and the dashboard.
   - **The prediction's lesson, for the next release:** for an upgrade between two commits, predict evals = at least those three
     `kit_commit` updates, plus every Job and the dashboard when `evals/harbor` or the dashboard's source changes. The envelope-path diff
     can't see values cap-deploy injects.
   - **Not edited:** PR #326's description still says every stage should plan nothing. It's merged, and editing it is an outward-facing
     change that wasn't worth it; this section is the correction.

### Part 2: approve and apply from the page, then the checks
1. **Approve:** version 15, approved 14:36:06Z, by the admin. The eval-run field was left empty.
2. **Apply,** run `294088558767305`, SUCCESS in 182 s (14:36:18Z to 14:39:21Z):
   - `approved_plan` is that plan run, changes 0/0/0/0/3;
   - core, admin and telemetry planned all skip and synced files only ("upgrade, plan all skip"), each re-planned skip; Terraform's apply
     was skipped ("nothing to create"), and its final plan read "No changes";
   - evals deployed {update 3} and re-planned skip 32;
   - inputs reused `fc9f19d6…`; `admin_code` SUCCEEDED with the source the bundle's own (`admin_code_at` 14:39:13Z); 5 deploy-history rows
     written.
3. **After:**
   - **`state upgraded`** (14:42Z): on M, `up-9bb75c69d018-0da5a43be29c` applied at 14:37:52Z, `admin_code_at` 14:39:13Z (L's was 07:29:02Z),
     inputs `fc9f19d6…` kept. The app's active deployment is a new SUCCEEDED one, created 14:37:52Z from the bundle's source (read after the apply).
   - **The re-plan,** run `1109366855167947` (14:40:24Z to 14:41:19Z): core skip 23, admin skip 2, Terraform "No changes" (124 unchanged),
     telemetry skip 10, evals skip 32. The three `kit_commit` updates are gone, because the Jobs' parameter now equals the installed
     commit.
   - **The deploy history:** 5 `ci_runs` rows for the apply run, `ref` `release 0da5a43be29c`, conclusion success, `change_id`
     `up-9bb75c69d018-0da5a43be29c` on all five, with evals change 3 and every other count 0, equal to the envelope's.
   - **EXPLAIN after the apply** (`explain 4f55259c post`, M17, 15:15Z): 31 of 31 queries parse and resolve.

### Part 3: the click-through (Austin in cap-admin)
1. **"Click through all green"** (Austin, relayed by the owner), in the order the owner set:
   - L's two defects: Value's Your metrics no longer fails, and Skills lists;
   - the "How a change set works" panel and the "Ask the assistant to explain this" button;
   - the Models tab (the visible Actions column) and the new "Model service policies & rate limits" panel;
   - Fleet's "Active in the last hour (as of ~25 min ago)".
   - The labels were read from `9987eeb0`'s code beforehand (`release-m/click-through.md`).
2. **The one token step wasn't shown.** Austin said yes to it (the assistant explaining a plan; about $0.07 to $0.16, at most about $0.35),
   but the gateway's usage table has no request to `cap_gateway.cap_assistant` from 07:25Z to 14:58Z (read 15:16Z). If it ran after that,
   it isn't recorded here.
3. **The tag:** `v0.0.1`, pushed after the click-through and pointing at `4f55259c`. `ship/tag.sh` rebuilds the release from the commit and
   pushes only if the anchor matches the staged one (`0da5a43b…`). The release workflow's run `46909671819` failed on the hosted-runner
   billing annotation, so the release page publishes when billing returns and the workflow is re-run. The tag is the record either way.

### Found live, handed to Release N
- **"Ask the assistant to explain this" appears after the rest of the page,** once its availability check returns. Release N reads
  availability once, app-wide, and holds the button's space.
- **Value's "Adoption and spend" should be the first panel** (Austin).
- **Value's "Your metrics" is blank, correctly:** no trial carries a `metric.*` reward, and `cap-benchmark-generate` has never run here.
  It fills the real way, with a generated benchmark, its proof, adoption, one gated run and its gate row; no row is written by hand.

### What the proof shows
- **An app-only upgrade:** the plan, apply and re-plan as expected once `kit_commit` is counted, and every query checked against the live
  schema before and after.
- **L's defects fixed on the install,** and M's new screens clicked through by Austin.
- **Not shown:** the assistant reading a plan live, and the GitHub release page.

### What stays
- Approval row version 15 (append-only).
- M's stored release in `cap_ops/releases/`, the install's inputs unchanged (`fc9f19d6…`), and the tag `v0.0.1`.
- PR #326's description as merged (its plan sentence is corrected here).
