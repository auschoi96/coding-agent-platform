# Evidence: the bundles take an environment's values from its kit.yaml (M17 PR-1c, 2026-11-21)

**In one sentence:** every bundle variable an environment sets now comes from `config/<env>/kit.yaml`, through one provider-free
Terraform module that also lists what's missing, and the bundles deploy any environment other than the kit's own through one generic
target, `kit`, so a new environment no longer adds four `targets:` blocks to release code, and dev deploys exactly what it did.

## Why
- Quickstart step 2 appended one target per bundle with the environment's values typed again (catalog, kit folder, four SP IDs, people,
  two warehouse lookups). In workspace mode a change set may touch only `config/<env>/**` and a few eval paths, and `bundles/**` is
  release code, so cap-deploy (PR-2a) would have had no target to deploy a new environment to. Git-mode CI needs the same values, so
  the mapping lands first with CI as its first caller.

## The change
- **`config/<env>/kit.yaml`** gets an optional `bundles:` section: the values only one bundle reads, per bundle (dev's: the command
  center's `admin_user`, the alert emails, the review queues' reviewers and the two eval schedules it opts in to). kit.tf checks its
  shape and that every value is a quoted string, like the rest of the file.
- **`infra/terraform/workspace/modules/bundle-vars`** (no providers, no data sources, read with `terraform console`, the
  `client-files` pattern). It reads the environment's kit.yaml and each `bundles/<bundle>/databricks.yml`, maps kit.yaml's shared keys
  to the bundles' variable names (`ci_client_id` → `ci_application_id`, …; the bundle variables keep their names, because
  `bundles/core/resources/model_services*.yml` reads `probe_application_id` and is in the change manifest, so a rename would start
  dev's paid on-change eval), adds `environment` and cap-trial's secret name, and applies `bundles.<bundle>` on top. Outputs: `vars`,
  `target` (one named after the environment if a bundle has it, else `kit`) and `problems`: a variable without a default that nothing
  supplies (naming the kit.yaml key to set), an unknown bundle or variable, a value for a variable that has a lookup, a list or mapping,
  a value with a newline, an `environment` set per bundle, and a target named after the environment that only some bundles have. It
  also outputs kit.yaml's `workspace_host`.
- **The bundles:** each `dev` target keeps its name, host, root path (its state), `default: true`, bound resources and extras
  (`coding_opus`, the `--kit-tests` build) but no longer sets values. A new target `kit` has no host (DABs can't interpolate
  `workspace.host`, CLI acceptance test `bundle/variables/host`), so the deploying identity's workspace is checked against kit.yaml's
  `workspace_host` before any bundle command; its state path is `${var.kit_folder}/.bundle/<bundle>/${var.environment}`, so two
  environments in one workspace never share state, and the command center (which reads `.bundle/<bundle>/$CAP_BUNDLE_TARGET/state`)
  finds it. Every bundle declares `environment`. Dev stays the default target on purpose: without a default, every `databricks` command
  run inside a bundle folder fails with "please specify target" (the CLI resolves bundle auth first), and since dev's host is the kit's
  own, a bundle command that leaves out `-t` fails for any other workspace rather than deploying there. The command center's `warehouse_id` and the evals' `eval_warehouse_id` look up the `cap-evals` warehouse by
  name (the quickstart's appended targets did the same), and `${bundle.target}` became `${var.environment}` in the app's settings and
  the trials' developer drop-ins path.
- **CI:** `.github/actions/bundle-vars` writes one file of `export BUNDLE_VAR_<name>=<value>` lines per bundle (`jq @sh` quoting) and the
  target; `bundles.yml` installs the pinned Terraform (`hashicorp/setup-terraform@dfe3c3f`, 1.17.1, as config-check, policy-accept and
  probes already do) and every bundle command sources its own bundle's file (one bundle's `warehouse_id` is a value, the command
  center's a lookup, so values are never set job-wide) and passes `-t`. config-check runs the module's tests and its `problems` for every
  `config/<env>/kit.yaml` (replacing "every target sets the variables without a default"), and the client pin check reads an
  environment's Claude Code and Codex versions from `bundles.evals` or the bundle default. With a fourth workflow installing Terraform,
  the pin step also checks that every `hashicorp/setup-terraform` step names a `terraform_version` and that it is `docs/toolchain.md`'s.
- **Docs:** quickstart step 2 writes `bundles:` instead of appending targets, step 3 writes the values once in the cap-ci terminal
  (clearing any `BUNDLE_VAR_*` the terminal already has and any earlier values files, and writing new ones only when kit.yaml has no
  problems and the terminal is signed in to its workspace), and every bundle command sources them in a subshell and passes `-t kit`. Every recipe that edited or read a target's variables (kit-admin's change, evals, evals-adjust and
  install pages, the admin playbook, customer-tasks, the task-from-pr skill, the telemetry README) now edits or reads `bundles.<bundle>`
  in `kit.yaml`; the recipe for an environment's own model service adds a target named after it to all four bundles, copied from
  `kit`. Gap 78.

## Proof (2026-11-21, from `f9bbcd4`)
- **Dev unchanged, value by value:** `bundle validate -o json` as cap-ci for all four bundles on `main` and on this branch (with the
  module's values as `BUNDLE_VAR_*`, `-t dev`): resources, workspace, bundle, sync, artifacts and permissions are identical in all four,
  and so is every variable, the two warehouse lookups included (`e180c7378402e1f5`); the only difference is the new `environment`, `dev`.
  The four `bundle plan -t dev` runs as cap-ci: core, admin and telemetry 0 to add, 0 to change, 0 to delete; evals updates its six
  Jobs' wheel and nothing else (the task-from-pr skill, which the wheel carries, gained `-t kit`). Terraform's plan
  of dev as cap-ci: "No changes" (exit 0), so the change manifest is untouched; no file it hashes is edited.
- **The generic target:** `bundle validate --strict -t kit` as cap-ci with no `workspace.host`, a scratch `kit_folder` and environment
  `scratch`: all four pass, with the host from the environment and the state under `.bundle/<bundle>/scratch`. validate creates the bundle root folders (four empty `.bundle/<bundle>` folders under the
  scratch path), so the scratch folder was deleted afterwards.
- **Host check:** the action's script with a kit.yaml naming another workspace stops before writing any value
  (`config/other/kit.yaml names workspace https://other.example.invalid, but this job deploys to https://fe-sandbox-…`). The quickstart
  block, in zsh and in bash: signed in to dev's workspace it writes the four files (`bundle values written: dev in https://fe-sandbox-…`);
  signed in elsewhere (a stub `databricks`, and once the default profile of another workspace) it writes none, removes an earlier run's
  files and names both hosts, so the bundle commands after it stop at the missing file.
- **Known answers:** the module's 7 runs (dev's exact values; a target named after the environment in core only, which names the other three; another environment on target `kit`, with a per-bundle override, a
  lookup taking no value and a default left alone; missing bundle values named with where to set them; a missing shared key named by
  its kit.yaml name; `bundles:` as a string; six kinds of bad value); kit.tf's 40 runs (3 new: a `bundles:` section of strings
  accepted, a bundle entry that isn't a mapping and an unquoted `yes` refused) and dev's own file.
- **CI and docs paths:** the action's script run locally for dev wrote the four files and `target=dev`; the quickstart's block, in zsh
  and in bash with two stale `BUNDLE_VAR_*` exported, cleared them, printed `"[]"` and wrote files byte-identical to the action's; step 2's new check prints `true` for dev and `false` for a missing
  environment. config-check's changed steps pass on a clean copy of the branch (bundle values, client pins, model services, the
  Terraform tests), and the pin step names a workflow whose `terraform_version` drifts (checked on a copy with `bundles.yml` at 1.16.0).
- **Verifier review (2026-11-21) found, and this fixes:** the generic target's state path had no environment (two environments in a
  workspace would share state, and the command center read the wrong path); about twenty recipes still edited or read a target's
  variables, which would have been silent no-ops; no check that the deploying identity's workspace is the environment's; the pin check
  passed a setup-terraform step without a version; the local `bundle-ci.sh` helper (not kit code) now loads dev's values and passes
  `-t dev`.
- **No recipe left on targets** (coach's condition, 2026-11-21): a grep over `.agents/`, `docs/` (not `docs/evidence/`), `bundles/`,
  `evals/harbor/`, `skills/`, `README.md` and `.github/` for `targets.<env>.variables`, `.targets[env(E)].variables`, "under `variables:`
  in", "in the … target", `-t $KIT_ENV`, `-t <env>` and "the evals/telemetry/admin target" finds one line: `change.md`'s new recipe for
  an environment's own model service, which deploys `-t <env>` once every bundle has that target.
- **Fixes found on the way:** a conditional between a bundle mapping and `{}` crashed the console on the bad-values fixture (now
  `try(merge(m), {})`); a first draft would have given the command center telemetry's warehouse, caught by the value diff.

## Limits
- An environment's own model services need a bundle target named after it (git mode): includes resolve before variables, so the generic
  target can't include an environment's file (gap 78). config-check names a configured service `bundles/core` doesn't create.
- The kit's own CI deploys only `dev` (`KIT_ENVIRONMENT: dev` in `bundles.yml`); target `kit` is proven by validate, not yet by a
  deploy. Its first deploy is cap-deploy's on a fresh workspace (PR-2a, clean room 4a).

## Model-service rule (2026-11-21, the small PR before PR-2a)
- **Why:** cap-deploy (PR-2a) has no config-check until PR-11, so config-check's model rules must hold before any of its deploys.
  Written again in Python they'd be a second copy; in the module, CI's bundle values step, config-check's bundle-values step and
  cap-deploy all read one. config-check keeps its own copy for now (coach): a later PR drops it once this one has been green there.
- **The rules in the module**, for every `*.cap_gateway.*` name the environment's coding-agent config names (model lists, defaults
  as a mapping or a list, smart-default tiers), read from the config whatever its shape (a shape that isn't a list of names is named,
  rather than failing the module), and a missing or unparseable `coding-agent-config.json` is named too:
  - **catalog:** it is in kit.yaml's catalog;
  - **created:** `bundles/core` creates it for the target that deploys the environment (`databricks.yml` and `resources/*.yml`: base
    `resources.model_services` plus `targets.<target>`, by `model_service_id` or key), and so every `terraform.extra_model_services`
    entry;
  - **granted:** it is one Terraform grants EXECUTE on, the kit's three or `extra_model_services` (`main.tf` `local.model_services`).
  - **Not repeated:** the kill switch. Terraform's plan already refuses one that names a service it doesn't grant on, with the same set
    (`outputs.tf`, precondition on `killed_model_services`), and fails on a missing `kill-switch.json` (`main.tf`, `file()`); cap-deploy
    runs that plan before any Terraform apply, and the bundle stages before it don't read the kill switch. The module checks only that
    `kill-switch.json` exists and holds a `killed_model_services` list, so a run stops before its first stage instead of at
    Terraform's, after core and admin (coach).
- **Parity, run on all of it:** the fixture repo `modules/bundle-vars/tests/fixtures/repo-models` (a base service, one named by
  `model_service_id`, one under `targets.prod`, a missing default, a missing smart-default tier, one in another catalog, a missing
  extra, a `system.ai` service, a kill-switch entry; environment `prod` with its own target, `staging` without). config-check's model
  step, extracted from the workflow and run in the fixture repo, reported these 22 findings (reduced to environment, rule, service):
  ```
  prod catalog other.cap_gateway.svc_base
  prod created cat.cap_gateway.svc_missing
  prod created cat.cap_gateway.svc_tier_missing
  prod extra svc_gone
  prod granted cat.cap_gateway.svc_base
  prod granted cat.cap_gateway.svc_missing
  prod granted cat.cap_gateway.svc_named
  prod granted cat.cap_gateway.svc_tier_missing
  prod granted other.cap_gateway.svc_base
  prod killswitch svc_base
  staging catalog other.cap_gateway.svc_base
  staging created cat.cap_gateway.svc_missing
  staging created cat.cap_gateway.svc_prod
  staging created cat.cap_gateway.svc_tier_missing
  staging extra svc_gone
  staging extra svc_prod
  staging granted cat.cap_gateway.svc_base
  staging granted cat.cap_gateway.svc_missing
  staging granted cat.cap_gateway.svc_named
  staging granted cat.cap_gateway.svc_tier_missing
  staging granted other.cap_gateway.svc_base
  staging killswitch svc_base
  ```
  The module's problems, reduced the same way, are the same 20 findings minus the two kill-switch lines (Terraform's rule): `diff`
  prints nothing. Neither flags the `system.ai` service, and both resolve `model_service_id`. The wording differs on purpose:
  config-check names "target staging", which doesn't exist; the module names `kit`, the target that deploys it. The module's tests
  hold these answers (15 runs: the created rule for both environments, the catalog and grant rules, odd shapes, a missing config
  and kill switch, a config that isn't JSON, a kill switch that is unreadable or holds a number), and
  dev's problems stay empty.

## The kit commit a release records (2026-11-22, the second small PR before PR-2a)
The eval Jobs pass `--kit-commit` to the harbor task, which writes it into `cap_evals.harbor_trials.kit_commit` and the MLflow run.
It was `${bundle.git.commit}`. A release has no `.git`, and as cap-ci `bundle validate -o json` of a release of `a99224d` resolved
all three to `""`, so every trial cap-deploy runs would record no commit. That validate differed from the checkout's in those three
values only.

- **The change:**
  - `bundles/evals` gets a variable `kit_commit`, default `${bundle.git.commit}`, and the three Jobs pass `${var.kit_commit}`.
  - The bundle-vars module takes an optional `kit_commit`: cap-deploy will pass the release's commit, the full SHA
    `build_wheel.py --write-manifest` prints. The module refuses:
    - a value that isn't a full 40-character SHA, the empty string included;
    - a repository with no `.git` (a release) whose evals bundle declares `kit_commit` but gets no value;
    - `bundles.evals.kit_commit` in kit.yaml, which is the deploy's to set, like `environment`.
  - Without a value, the module's `vars` leave `kit_commit` out, so a checkout gets no `BUNDLE_VAR_kit_commit` and the bundle's
    default applies. An empty `BUNDLE_VAR_kit_commit` would replace the default and record `""`.
  - **What the module doesn't guard:** a `bundle deploy` run by hand from a release folder skips the module and gets `""`. So
    `harbor_job.py` refuses a `--kit-commit` that isn't a full SHA at the argument (exit 2, before Harbor runs or a row is written;
    the verifier's finding): an empty value can't reach the append-only table by any path. Without a commit (a one-time scratch
    submit), leave the flag out and the column is null.
- **Git mode is unchanged:** as cap-ci, `bundle validate --strict -o json` (target `dev`) before and after gives identical resources.
  The only difference is the new variable, whose value is the checkout's commit (`a99224d`).
- **A release:** `bundle validate --strict` of a release copy of this change gives `""` in all three Jobs without a value. With
  `BUNDLE_VAR_kit_commit=a99224d…`, all three get the SHA.
- **The module:**
  - In a normal checkout (`.git` a folder) and in a worktree (`.git` a file), dev's problems stay empty.
  - In a release, the missing value is named; with `-var kit_commit=<sha>`, problems are empty and evals' `kit_commit` is the SHA.
  - Tests: 18 runs (3 new, and the bad-values run gains `kit_commit`).
  - `harbor_job.py`: `commit_sha` refuses `""`, a short SHA, uppercase and a label; `main()` exits 2 on `--kit-commit ""` (5 tests).
  - Who passes `--kit-commit`:
    - only the harbor tasks of `cap_harbor_regression`, `cap_harbor_codex` and `cap_harbor_terminus`, each with `${var.kit_commit}`;
    - `cap-evals-on-change` starts the regression Job and passes no task arguments;
    - `cap-record-trials` (`results.py`) records `kit_commit` null;
    - config-check only reads `harbor_job.py` for pins.

    The flag stays optional: left out, the column is null.
- **What a plan shows:** the three Jobs' `--kit-commit` changes whenever the deployed commit differs from the plan's. A PR's commit
  is never the deployed one, so every PR's bundles plan lists these three updates (#166's did, right after #165 had deployed). They
  record which commit deployed the Jobs; a PR body names them, and a reviewer reads them as expected.
