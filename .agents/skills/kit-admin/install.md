# Install the kit

Follow `docs/quickstart.md` in its order: step 0 (values), the pre-flight checks, step 1 (service principals), step 2 (repository
files), steps 3 to 5 (deploys as `cap-ci`), step 6 (checks), and steps 7 and 8 if chosen. This file adds what an agent needs on top:
what to ask, how to tell whether a step is already done, and who runs each step. `P` below is the admin's profile; source the values
file in the same command as anything that reads it (`source ~/cap-values.sh && ...`), since each of your shell commands starts fresh.

## 1. Assess (read-only)
1. **Repository.** You're at the root of the admin's clone (`docs/quickstart.md` exists). Note the branch and `git status --short`; the
   install's files go on a new branch, so uncommitted work elsewhere is the admin's to keep or set aside.
2. **Tools.** `databricks version` (1.24 or later), `terraform version` (1.17.x), `jq`, `perl`, and `yq` for the static checks. Name
   what's missing and where the pin is (`docs/toolchain.md`); don't install system tools yourself. If `terraform version` fails or shows
   another version, run `which -a terraform`: another `terraform` (an Anaconda shim, for one) may shadow the real one on `PATH`. Find the
   copy that reports 1.17.x and, as `docs/toolchain.md` says, call it by its full path: put `TF=<that path>` in the `cap-ci` terminal
   block and write every Terraform command you hand over as `$TF -chdir=infra/terraform/workspace …`.
3. **Profile.** Ask for it (SKILL.md rule 1). Read the host from it without credentials:
   `databricks auth describe --profile P -o json | jq -r .details.host`.
4. **Resume.** If `~/cap-values.sh` exists, read it and check what's done:

   | Step | Done when |
   |---|---|
   | 0 | The values file sets every key in quickstart step 0 (`KIT_ENV` to `KIT_TRACE_TABLE`) |
   | 1 | `databricks service-principals list --filter 'displayName sw "cap-"' -p P -o json \| jq -r '.[].displayName'` lists `cap-ci`, `cap-probe` and `cap-eval`, and the values file has their `CAP_*_APP_ID` lines and `KIT_FOLDER`. `databricks grants get-effective catalog $KIT_CATALOG --principal $CAP_CI_APP_ID -p P` shows `USE_CATALOG`, `USE_SCHEMA`, `CREATE_SCHEMA` and `MANAGE`, and `databricks grants get-effective table $KIT_TRACE_TABLE --principal $CAP_CI_APP_ID -p P` shows `SELECT` (or pre-flight check 14's `account users` line printed `true`) |
   | 2 | `infra/terraform/workspace/env/$KIT_ENV.tfvars` and `config/$KIT_ENV/` exist, and `yq ".targets.$KIT_ENV" bundles/core/databricks.yml` (and the same for `admin`, unless the tfvars has no `admin_app_name`, `telemetry` and `evals`) isn't `null` |
   | 3 | `databricks schemas get $KIT_CATALOG.cap_gateway -p P`, `databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.coding_default -p P` and `databricks postgres get-project projects/cap-tfstate -p P` answer, and (with the command center) `databricks apps get cap-admin -p P` does |
   | 4 | The published config matches `config/$KIT_ENV/coding-agent-config.json` (drift check in `operate.md`), and `databricks tables get $KIT_CATALOG.cap_obs.gateway_requests -p P` and `databricks tables get $KIT_CATALOG.cap_obs.agent_sessions -p P` answer, and (if `KIT_DEVELOPERS` includes the admin, who can then read the volume) `databricks fs ls dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/config/$KIT_ENV -p P` lists `client.json` |
   | 5 | `databricks alerts-v2 list-alerts -p P -o json \| jq '[.[] \| select(.display_name \| startswith("[cap]"))] \| length'` is 5 (10 with evals); the paused count (`.schedule.pause_status == "PAUSED"`) is 5 (6 with evals: the canary-missing alert ships paused with the canary); with evals, `databricks jobs list --name cap-harbor-regression -p P` finds the Job, and `databricks jobs get <its job_id> -p P -o json \| jq -r .run_as_user_name` is the `cap-eval` application ID (`jobs list` shows `run_as` as null) |

   Tell the admin where the install stands and resume from the first step that isn't done. If the steps already done aren't this
   admin's (someone else's install, or a test, still in progress in that workspace), stop and ask: taking it over can spoil their run.

## 2. Interview
Ask one topic at a time. For each question, show what you found, recommend a default, and say what the answer changes or costs. If the
harness has a structured question tool, use it, up to four related questions at once.

**Part A, the values file.** Look up what can be looked up (workspace and account ID: quickstart step 0's commands) instead of asking.

| Question | Offer | Default | Sets |
|---|---|---|---|
| Name of this installation | `staging` or `prod`; lowercase, no spaces, never `dev` | `prod` if there's one workspace | `KIT_ENV` |
| Kit catalog | The bounded listing in quickstart step 0 (managed catalogs with storage that you own or own through a group, names only, 20 at most; never the full `catalogs list`); it needs Default Storage or a managed location (pre-flight check 3); a Default Storage catalog is created in Catalog Explorer, not the API. `cap-ci` gets `MANAGE` on it, so recommend one that holds nothing else | — | `KIT_CATALOG` |
| Kit folder | Not a choice: step 1 appends `KIT_FOLDER` (`cap-ci`'s home, `/Workspace/Users/<cap-ci's application ID>`) once `cap-ci` exists, so don't write it here. Never changed later; not `/Workspace/Shared`, which every user can write | `cap-ci`'s home | (step 1) |
| Warehouse for the usage views, dashboard and alerts | `databricks warehouses list -p P -o json \| jq -c '.[] \| {id, name, cluster_size, enable_serverless_compute, auto_stop_mins}'`. With alerts on, they query it 216 times a day (quickstart, "What it costs") | a 2X-Small serverless warehouse with the shortest auto-stop | `KIT_WAREHOUSE_ID` |
| Who gets alerts, dashboards and eval reviews | must be a workspace user, not a group (check 11) | the admin (`current-user me`) | `KIT_ADMIN_EMAIL` |
| The unified trace table | pre-flight check 14's first line prints it (`not set up`: step 1 has an account admin turn on a preview and a metastore admin set the table up, in the UI; then look it up again) | — | `KIT_TRACE_TABLE` |
| Who may call the org models | an account-level group or a user; a workspace-local group fails at Terraform's grants. Ask the admin to confirm it's an account group (Account console > User management > Groups): a workspace profile can't check it, and `databricks account …` needs an account-level profile. Ask too whether they're in it, which step 6's gateway call needs; include themselves to test | — | `KIT_DEVELOPERS` |

Show the file, write it after a yes (append nothing secret), then run every pre-flight check in `docs/prerequisites.md` with
`DATABRICKS_CONFIG_PROFILE=P`. Report them as a table: check, result, and, for each wrong answer, the fix and who makes it, from that
document's "If the answer is wrong" table. A missing preview, catalog, Lakebase or an admin-rights problem stops the install until
fixed; a missing model or Sandboxes changes Part B.

**Part B, what developers get.** Ask after the pre-flight checks, which narrow the options.

| Topic | Question | Offer | Default | Lands in |
|---|---|---|---|---|
| Harnesses | Claude Code, Codex or both, and which `ug` starts by default | only these two are config agents (`CODING_AGENT_CLAUDE_CODE`, `CODING_AGENT_CODEX`) | both; Claude Code default | `enabled_agents`, `default_agent` in `config/$KIT_ENV/coding-agent-config.json` |
| Models | The backing model and fallback of each org service: `coding_default` (Claude Code's main model), `coding_fast` (Claude Code's small model), `coding_codex` (Codex) | Claude: `databricks api get /api/2.1/unity-catalog/model-services -p P -o json \| jq -r '.model_services[] \| select((.supported_api_types // []) \| index("anthropic/v1/messages")) \| .name' \| grep claude`; Codex: the same with `codex/v1/responses` and `gpt-`. Check each pick with `databricks registered-models get system.ai.databricks-<model> -p P` | the kit's (Sonnet 5.5 → Sonnet 5, Haiku 5.5 → Haiku 4.5, GPT-6.1 Sol → GPT-6 Sol), if pre-flight check 4 found them | `bundles/core/resources/model_services.yml`, plus the labels in the Claude drop-in and the Codex catalog |
| More models | Extra services, for example an Opus for Claude Code. Without one, step 2's strip block points Claude Code's Opus default (`ANTHROPIC_DEFAULT_OPUS_MODEL`, which the `opus` alias uses) at `coding_default`: say so | as above | none at install | after the install: `change.md`, "Add a governed model" |
| Rate limit | Requests per user per minute on each service | — | 120 | `user_requests_per_minute` in the `bundles/core` target |
| Direct model access | Block calls to `system.ai` models that bypass the org services? | pre-flight check 5 | not during the install: a metastore admin's job, untested on `system.ai` (playbook section 3). If check 5 printed `true`, say what it means (anyone can call `system.ai` models directly, past the kill switch and the kit's limits) and leave it for later | a prepared plan for the metastore admin |
| MCP servers | Which servers developers get | `databricks ai-gateway list-mcp-services --parent schemas/system.ai -p P -o json \| jq -r '.[].name'` (and the kit catalog's schemas, if they made their own) | `system.ai.genie_one_mcp`, if pre-flight check 12 finds it. For any other server, offer to measure it first (`change.md`, "MCP servers"; an eval run after step 5, so in an unattended run a handoff). Say who can call them: the kit makes no MCP grants, so a `system.ai` server is open to every account user unless `system.ai` is locked down, not only to `KIT_DEVELOPERS` | the config and the allowlists, for every harness's files even if one is disabled (`change.md`, "MCP servers") |
| Skills | Roll out skills now? | `skills/` | no: publishing to Unity Catalog needs customer storage (gap 41), and MDM machines get none (gap 62) | after the install: `change.md`, "Skills" |
| Policy tiers | Standard for everyone (always); strict for whom; MLflow tracing of Claude Code sessions? | `docs/harness-tiers.md`, the READMEs under `policies/` | standard only. Tracing stores prompts and responses in full | the files that go to machines (without MDM, `policy_tiers` in `config/$KIT_ENV/client.json`, only when they want more than standard: it applies to every machine of the environment); tracing also needs Terraform values (`change.md`, "Policy tiers") |
| Command center | Deploy the read-only command center app (`bundles/admin`)? | one screen for evals, deploys, models and access, the fleet and changes, read with the admin's own rights; its compute runs while it's started, about 12 DBU a day (quickstart, "What it costs") | yes | `admin_app_name` in the tfvars, the `bundles/admin` target, step 3's second deploy |
| Usage alerts | On now, or later | about 146 DBU a day on a Small warehouse in the kit's own workspace | later: they ship paused | `alert_pause_status` in the `bundles/telemetry` target |
| Evals | Deploy the eval layer? | pre-flight check 10 (Sandboxes); about $1.60 a night once the canary runs | yes if Sandboxes answer | `KIT_EVALS`; the `bundles/evals` target |
| Task images | Build your own eval task images? | needs `cap-image-publisher`, a runner that pulls from Docker Hub, and Artifact Registry; registry versions can't be deleted | no | step 1's optional principal, step 7 |
| Rollout | MDM (macOS), or without MDM the kit's installer, which each developer runs (macOS and Linux) | quickstart step 8 | the admin's | `KIT_ROLLOUT`; `cap-provisioning` for MDM |
| Client versions | Which `ug`, Claude Code, Codex and Databricks CLI versions machines get | `config/$KIT_ENV/client.json`, which step 2's copy brings: the versions the kit tested | the kit's; another version is a change after the install (`change.md`, "Harness and `ug` versions") | `client.json` |
| CI | Set up GitHub Actions now or later | quickstart step 2, "CI" | later: run steps 3 to 5 from this machine first | `KIT_CI` |

`model_services.yml` is shared by every environment in this repository. If another environment is installed already, changing a
backing model there changes it too at its next deploy: say so, and offer a new service for this environment only instead (`change.md`).

## 3. Plan
Before anything is created, show one summary built from the answers: what the install creates, what it changes workspace-wide and what
it costs while installed (the quickstart's sections of those names, narrowed to the choices), the steps the admin will run and why
they're theirs, and what's untested. Get one yes for the plan; each step below still gets its own.

## 4. Apply
Check each step's "done when" row first.

**Step 1, service principals.** You run the `create` loop (with the optional principals the answers need) and the block that appends
their IDs to the values file, as the admin's profile. Then:
- the catalog grant: you, if `databricks catalogs get $KIT_CATALOG -p P` shows the admin as owner or they hold `MANAGE`; otherwise
  prepare it for the catalog's owner or a metastore admin;
- `cap-ci` into the workspace `admins` group, and `cap-ci` as Manager of `cap-eval`: the admin, in the UI, as the quickstart says, with
  the click paths in quickstart step 1. Pick `cap-ci` by application ID (display names repeat across installs in one account). Check
  the admins group with quickstart step 1's `cap-ci in admins` line: members match by their numeric `id`, `$CAP_CI_ID`, not by name.
  Check the Manager role with step 1's `cap-ci is a Manager of cap-eval` line (the account rule-set GET, which works with a workspace
  profile). Say step 4 fails on `databricks_access_control_rule_set.eval` without it;
- the system-schema grants: only if pre-flight check 8 printed `false`; prepare them for a metastore admin;
- the unified trace table: if check 14 printed `not set up`, prepare the preview (an account admin) and the setup (a metastore admin,
  AI Gateway > Govern > Traces) as handoffs; if its `account users` line printed `false`, prepare step 1's grant for the table's owner
  or a metastore admin. Step 4 fails on the session views without it. Who else reads the table is the owner's call, not the kit's;
- `cap-ci`'s secret: a handoff. The admin mints it with step 1's command and keeps it (with `KIT_CI=github`, `gh secret set
  DATABRICKS_CLIENT_SECRET` instead of the clipboard). Prepare the same for `cap-probe` when the probes are set up. Don't suggest a
  Unity Catalog secret for it: that's how the kit's own workspace stores its secrets (`infra/terraform/workspace/README.md`), not the
  install's.
  Right after the mint, the admin lists `cap-ci`'s secrets (quickstart step 1): a first install has exactly one row; a second one means
  something else minted a secret, which you flag at once, not at step 9. The lifetime is explicit (`--lifetime 7776000s`).

**Step 2, repository files.** Create the branch (`git switch -c install-$KIT_ENV`), then run step 2's blocks with the values file loaded:
the tfvars file (plus the optional principals' lines), the copy of the `dev` folders (it brings `client.json`) with its check (which must print `dev leftovers: none`), the block that
strips the kit workspace's own extra services (such as `coding_opus`) from the copied config and drop-in, with its check (a `grep`
that prints names and never fails: read its output, which must be the three `cap_gateway.coding_*` names and the config's MCP
servers only), any further block the quickstart has there, and the bundle targets (four; three without the command center, whose tfvars
line you then leave out too). Then apply Part B:
- **Harnesses:** for a harness the admin doesn't want, remove its `enabled_agents` entry and set `default_agent`. Keep its folders under
  `policies/` (the static checks read the Codex files for every environment, the installer without MDM installs both harnesses and
  their files whichever are enabled, and MCP changes keep them in step); just leave them out of step 8's MDM package. The kit still creates `coding_codex`, and Terraform still grants all three services to `KIT_DEVELOPERS`, so
  developers can call Codex's model through the gateway even with Codex off. Say so. To close it, list `coding_codex` in the kill switch;
  that also cuts `cap-probe`'s and `cap-eval`'s grants on it, so the Codex probe and the `cap-harbor-codex` Job fail until it's restored.
  `bundles/evals` deploys `cap-harbor-codex` either way, and the nightly canary (paused at install) runs it too once unpaused.
  Default: leave the kill switch empty and put the choice to the admin (in an unattended run, at the top of the handoff).
- **Models:** edit the destinations in `model_services.yml`, and the labels that name the backing model: the service `comment`, the
  `label`s in `policies/claude/$KIT_ENV/managed-settings.d/50-cap-gateway.json` and the `display_name` in
  `policies/codex/$KIT_ENV/model-catalog.json`.
- **MCP servers:** `change.md`, "MCP servers". That includes Codex's files even when Codex is off (the static checks read them), and
  `policies/codex/standard/requirements.toml`, which every environment shares: say that the change also allows the server in the
  others' Codex allowlists.
- **Rate limit and alerts:** add `user_requests_per_minute` under `variables:` in the `$KIT_ENV` target block step 2 appended to
  `bundles/core/databricks.yml` (the 120 default is the bundle's root `variables:`; don't change that); `alert_pause_status: UNPAUSED`
  under the same block of the telemetry target, only if they want alerts on and only after step 6's gateway call (the quickstart says why).
- **Without evals:** keep the evals target anyway (step 5 skips its deploy).

Run the static checks, show `git status --short` (the new environment's files are untracked, so `git diff --stat` alone misses them)
and the main changes, and ask to commit. The commit comes before step 3: the deploys read the working tree, but the branch is the record
of what was applied, and the drift check reads it with `git show`. In an unattended run, the commit is the handoff's first step. With
`KIT_CI=github`, also make the workflow edits in quickstart step 2's "CI" list; the repository secrets and the runner are a handoff to
whoever administers the repository.

**Step 3, `bundles/core` and `bundles/admin`.** A handoff: the `cap-ci` terminal block (SKILL.md, "Handing a step to the admin"), then
step 3's two lines, core's validate and deploy, then the command center's validate, deploy and `bundle run` (skip that line without the
command center), saved to `$HOME/cap-step3.txt`. Check afterwards: the `cap_*` schemas, the three services and their owner (`databricks ai-gateway get-model-service
model-services/$KIT_CATALOG.cap_gateway.coding_default -p P -o json | jq -r .effective_owner` must be `cap-ci`'s application ID: an
owner can't be changed later, gap 46; the field is `effective_owner`, not `owner`, which is null), the warehouse `cap-evals`, the project `cap-tfstate`, and
`databricks apps get cap-admin -p P -o json | jq -r '.app_status.state, .url'` (`RUNNING`, then its URL). Step 4 looks the app up by name,
so it has to exist first.

**Step 4, Terraform.** If pre-flight check 6 found a published config, save it yourself first, with the admin's profile (a read):
`databricks api get /api/ai-gateway/v2/coding-agent-configs -p P -o json > ~/coding-agent-config-before.json`. Then hand over step 4's
block for the `cap-ci` terminal, with the import lines uncommented if needed, ending at `plan -out` plus the `show` into
`$HOME/cap-tfplan.txt`. Read the plan: list what it creates, the coding-agent config it publishes (and, after an import, what it
replaces), and every delete or replacement; say that the config overwrite after an import is untested. After the admin applies and the
second plan exits 0, run the drift check (`operate.md`) and `databricks tables get $KIT_CATALOG.cap_obs.gateway_requests -p P`. If
`KIT_DEVELOPERS` includes the admin (only they and `cap-probe` can read the volume), also check what developer machines will install:
`databricks fs ls dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/config/$KIT_ENV -p P` lists `client.json`, and `.../clients/clients`
lists `install.sh`. With the command center, the plan creates two grants for the app's service principal; check them with `databricks
grants get schema $KIT_CATALOG.cap_gateway -p P -o json`, which lists the app's `service_principal_client_id` (from `apps get`) with
`USE_SCHEMA` and `READ_METADATA`. Then prepare quickstart section 9's expiry record for the admin's own terminal (only an SP's manager can
list its secrets): one `INSERT` per secret, from the `id` and `expire_time` of step 1's `list` output (no secret values involved). Confirm
with a read: `SELECT principal_name, expire_time FROM $KIT_CATALOG.cap_obs.secret_expiry`.

**Step 5, telemetry and evals.** A handoff: step 5's two deploys (the second only with `KIT_EVALS=yes`), saved to `$HOME/cap-step5.txt`.
Check the alerts and Jobs as in the resume table, and the dashboards with `databricks lakeview list -p P -o json | jq -r '.[] |
select(.display_name | startswith("Coding-agent")) | .display_name'`.

**Step 6, check it works.** You can run these as the admin, each after a yes (rule 5), once step 5 has deployed what they use:
- the gateway call in step 6, if `KIT_DEVELOPERS` includes the admin (a fraction of a cent);
- with evals, the oracle run, which spends no model tokens. The quickstart runs it with `bundle run` in the `cap-ci` terminal; you start
  it as the admin instead (one of SKILL.md's deliberate differences: the Job runs as `cap-eval` either way). Start it with
  `databricks jobs run-now --json "{\"job_id\": <id>, \"job_parameters\": {\"suite\": \"suites/customer.yaml\", \"agent\": \"oracle\", \"attempts\": \"1\"}}" --no-wait -p P`
  (the ID from `databricks jobs list --name cap-harbor-regression`), follow it with `databricks jobs get-run`, and check
  `$KIT_CATALOG.cap_evals.harbor_trials` for reward 1 on every trial (the oracle's rows have `harness = 'oracle'`, and quickstart
  step 6 has the query for the latest one). The Job must run as `cap-eval`: check it with
  `databricks jobs get <id> -p P -o json | jq -r .run_as_user_name` (quickstart step 5). A `sandbox_failed` trial is excluded, not failed. This suite needs
  no task images (each trial downloads its repository from GitHub, so Sandboxes need outbound access); the nightly default suites do
  (step 7);
- the gateway row in `$KIT_CATALOG.cap_obs.gateway_daily`: check once, about 25 minutes after the call, after the wait; don't poll (each
  query can start the warehouse). Tell the admin you'll check it then, or that they can.
- sessions and online evals, after a `ug claude` or `ug codex` session or an eval run with a real agent: step 6's `cap_obs.agent_sessions`
  query (about 25 minutes, up to an hour on a new trace table). Say that `cap-session-review` runs at 06:00 UTC and puts flagged and
  sampled developer sessions in the `session-review` queue, which `KIT_ADMIN_EMAIL` reviews (it reads prompts and replies).
- the command center: give the admin its URL; they open it and allow it to act as them (once), which only they can do. If a panel says it
  can't read `system.lakeflow` (the Job runs), prepare step 6's grant for a metastore admin.
Dashboard sharing and turning on the usage alerts follow step 6's text; turning alerts on is a telemetry deploy, so a handoff.

**Step 7, task images (optional).** A handoff to whoever runs the CI runner; follow step 7. Registry versions can't be deleted, so
images are pushed only after the admin has checked them.

**Step 8, developer machines.**
- **With MDM:** the `cap-provisioning` secret is a handoff. You can prepare the pinned script: run step 8's download, both checksum
  checks and the one-line edit in a new folder outside the repository, and stop if a checksum fails. Step 8's `UG=` must be
  `config/$KIT_ENV/client.json`'s `ug_mdm.commit`; if it isn't, stop too: the checksums are for that commit only, and the admin reviews
  the script at theirs first. Then list the package contents for the enabled harnesses and the chosen tiers from step 8's table (step 8
  lists both harnesses; leave out a disabled one), plus Claude Code, Codex and the Databricks CLI at `client.json`'s versions. The
  admin uploads both to the MDM and scopes the policy to a few pilot machines first. Mention that the script is written for Jamf Pro
  (step 8 says what another MDM needs).
- **Without MDM:** nothing to upload: step 4 published the installer, `client.json` and the policy files to `cap_gateway.clients`. Prepare
  the developer page with the admin's values: step 8's `sed` line writes it to `$HOME/developers-$KIT_ENV.md`, outside the repository (run
  it after a yes, or put it in the handoff). Hand the admin its two commands to try on a test machine or container first; that needs the
  admin in `KIT_DEVELOPERS`, whose `READ VOLUME` on `cap_gateway.clients` lets the installer read what step 4 published. Don't run the
  installer yourself: it installs software and machine-wide files with `sudo`. Say what it does on every machine of the environment: both
  harnesses and both sets of policy files, whichever harnesses are enabled; the tiers in `policy_tiers`; an updater that installs later
  changes within 15 minutes, except policy files, which wait for each developer's `sudo`. Say it's best effort and tested on Linux only
  (step 8). If a developer's machine already gets the policy files from configuration management, the installer leaves files that match
  alone.
- Either way: try it on a test machine or container first, never on a laptop with another coding-agent setup (step 8 says why).

**Step 9, secrets.** List each kit principal's secret expiry (metadata only, no secret):
`databricks service-principal-secrets-proxy list <SP id> -p P -o json | jq -c '.[] | {id, expire_time}'`, and tell the admin the
dates. Rotation is in `operate.md`.

## 5. Hand over
Finish with a short summary: what's installed; what's paused (usage alerts, the nightly canary) and how to turn each on; each secret's
expiry date; where the command center and the dashboards are; which steps the admin ran that the kit hasn't tested; and that later changes go through this
skill (`change.md`) and removal through `operate.md`.
