# Install the kit

Follow `docs/quickstart.md` in its order: step 0 (values), the pre-flight checks (`docs/prerequisites.md`), step 1 (service principals),
step 2 (repository files), steps 3 to 5 (deploys as `cap-ci`), step 6 (checks), and steps 7 and 8 if chosen. Each step there has its
Done-when block, its commands and its Check. Run them through the loop (SKILL.md). This file adds the order of the questions, the
checks that differ from the quickstart's, and who runs each step.

`P` below is the admin's profile. Each shell command starts fresh, so source the values file in the same command
(`source ~/cap-values.sh && ...`).

## 1. Assess (read-only)
1. **Repository.** You're at the root of the admin's clone (`docs/quickstart.md` exists). Note the branch and `git status --short`. The
   install's files go on a new branch, so uncommitted work elsewhere is the admin's to keep or set aside.
2. **Tools.** `databricks version` (1.24 or later), `terraform version` (1.17.x), `jq`, `perl` and `yq` (v4). Name what's missing and
   where the pin is (`docs/toolchain.md`); don't install system tools. If `terraform` isn't 1.17.x, `which -a terraform` may show a shim
   (an Anaconda one, for one) ahead of the real one. Find the 1.17.x copy, put `TF=<its path>` in the cap-ci terminal block, and write
   Terraform commands as `$TF -chdir=infra/terraform/workspace …`.
3. **Profile.** Ask for it (SKILL.md rule 1). Read the host without credentials: `databricks auth describe --profile P -o json | jq -r
   .details.host`.
4. **Where the install stands.** If `~/cap-values.sh` exists, read it, then run each step's Done-when block in the quickstart, with the
   admin's profile:
   - Match service principals by application ID, not display name: `databricks service-principals get $CAP_CI_ID -p P -o json | jq -r
     .applicationId` must equal `$CAP_CI_APP_ID` (the same for `cap-probe` and `cap-eval`). Two installs in one account can share a
     display name, so step 1's name line can print `false` for the wrong reason. Check by ID, and say so.
   - Steps 3 to 6 have Done-when blocks too. Step 6's queries run once, after their wait: each query can start the warehouse.
   Tell the admin where the install stands, and resume from the first step that isn't done. If the steps already done aren't this
   admin's (someone else's install, or a test still running in that workspace), stop and ask: taking it over can spoil their run.

## 2. Interview
Ask one topic at a time. Look up what can be looked up instead of asking. For each question, show the menu with what you found, a
recommended default and "later", and say what the answer changes or costs. If the harness has a structured question tool, use it for up
to four related questions at once.

### Part A: the values file (quickstart step 0)
| Question | Menu, from what you found | Default | Sets |
|---|---|---|---|
| Installation name | `staging` or `prod`; lowercase, never `dev` | `prod` if there's one workspace | `KIT_ENV` |
| Kit catalog | The bounded list in quickstart step 0 (managed catalogs you own or hold through a group, 20 at most; never the full `catalogs list`). Recommend one that holds nothing else, and check it with pre-flight check 3. A Default Storage catalog is created in Catalog Explorer | none: the admin picks | `KIT_CATALOG` |
| Warehouse for usage views, dashboard, alerts | `databricks warehouses list -p P -o json \| jq -c '.[] \| {id, name, cluster_size, enable_serverless_compute, auto_stop_mins}'`. The alerts query it about 216 times a day | a 2X-Small serverless warehouse with the shortest auto-stop | `KIT_WAREHOUSE_ID` |
| Admin email (alerts, dashboards, eval reviews) | a workspace user, not a group (pre-flight check 11) | the admin | `KIT_ADMIN_EMAIL` |
| Unified trace table | pre-flight check 14 prints its name, or `not set up` (then Part D) | none | `KIT_TRACE_TABLE` |
| Who may call the org models | an account group or a user; ask the admin to confirm an account group (a workspace profile can't check it); ask whether they're in it, which step 6 needs | none | `KIT_DEVELOPERS` |

The kit folder isn't a choice: step 1 sets it to `cap-ci`'s home, and it's never changed later. Show the values file, write it after a
yes (no secrets in it), then run every pre-flight check in `docs/prerequisites.md` with `DATABRICKS_CONFIG_PROFILE=P`. Report them as a
table: check, result, and for each wrong answer the fix and who makes it, from that document's "If the answer is wrong" table. A missing
preview, catalog, Lakebase or admin right stops the install until fixed. A missing model or Sandboxes changes Part B.

### Part B: what developers get
Ask after the pre-flight checks, which narrow the options.

| Topic | Menu, from what you found | Default | Lands in |
|---|---|---|---|
| Harnesses | Claude Code, Codex or both, and which `ug` starts by default | both; Claude Code default | `enabled_agents`, `default_agent` in `config/$KIT_ENV/coding-agent-config.json` |
| Models | Each org service's backing model and fallback: `coding_default` (Claude Code's main model), `coding_fast` (its small model), `coding_codex` (Codex). Menus: the model-services command in `change.md`, "See what's available" | the kit's, when pre-flight check 4 found them (Sonnet 5.5 with Sonnet 5; Haiku 5.5 with Haiku 4.5; GPT-6.1 Sol with GPT-6 Sol) | `bundles/core/resources/model_services.yml`, the labels in the Claude drop-in and the Codex catalog |
| Rate limit | Requests per user per minute, per service | 120 | `user_requests_per_minute` (`bundles/core` target) |
| More models | Extra services, for example an Opus for Claude Code. Without one, step 2's strip block points Claude Code's Opus default (`ANTHROPIC_DEFAULT_OPUS_MODEL`, which the `opus` alias uses) at `coding_default`: say so | as above | none at install | after the install: `change.md`, "Add a governed model" |
| Direct `system.ai` calls | pre-flight check 5 | not during the install: a metastore admin's job (playbook section 3). If check 5 printed `true`, say what it means: anyone can call `system.ai` models past the kill switch and the kit's limits | a prepared plan for the metastore admin |
| MCP servers | `change.md`, "MCP servers": `system.ai.genie_one_mcp` when pre-flight check 12 finds it; the others from the same list | Genie One, if found | the config and the allowlists, for every harness's files, even a disabled one |
| Skills | `change.md`, "Skills" | none now: publishing to Unity Catalog needs customer storage (gap 41), and MDM machines get no skills (gap 62) | later: `change.md` |
| Policy tiers | standard for everyone (always); strict for whom; MLflow tracing of Claude Code sessions (prompts and replies in full) | standard only | `client.json`'s `policy_tiers` (without MDM); tracing also needs Terraform values (`change.md`) |
| Command center | the read-only app (`bundles/admin`): one screen for evals, deploys, models and access, read with the admin's own rights. Its compute runs while it's started (quickstart, "What it costs") | yes | `admin_app_name` in the tfvars, the `bundles/admin` target |
| Usage alerts | on now or later. About 146 DBU a day on a Small warehouse in the kit's own workspace | later: they ship paused | `alert_pause_status` (`bundles/telemetry` target) |
| Evals | Run the default suite nightly, and after every applied change: yes or later. The nightly run costs about $13.50 a night at list price on the default suite (`suites/calibrated.yaml`, 10 tasks), plus about an hour of serverless compute per Job, and each run after a change costs the same. The default suite needs no task images. Both ship paused: offer to turn them on, with their cost, once step 6's oracle checks pass. After a change, the Job `cap-evals-on-change` runs the eval Jobs if this kit version has it (`bundles/evals/resources/on_change.yml` exists; if not, the admin starts runs by hand, `operate.md`). For evals of their own work, offer the `kit-evals` skill after the install | the eval layer on if pre-flight check 10 (Sandboxes) answers; the nightly run paused | `KIT_EVALS`; `canary_pause_status`, `change_eval_pause_status` (`bundles/evals` target) |
| Task images | your own eval task images | no (needs `cap-image-publisher`, a runner, Artifact Registry; versions can't be deleted) | quickstart step 7 |
| Rollout | MDM (macOS), or without MDM the kit's installer (macOS and Linux) | the admin's | `KIT_ROLLOUT`; quickstart step 8 |
| Client versions | the versions in `config/$KIT_ENV/client.json`, which step 2 brings: the versions the kit tested | the kit's; another version is a change after the install | `client.json` |
| CI | GitHub Actions now, or later (run steps 3 to 5 from the admin's machine first) | later | `KIT_CI` |

`model_services.yml` is shared by every environment. If another environment is installed, changing a backing model there changes it too
at its next deploy: say so, and offer a new service for this environment only (`change.md`).

### Part C: your own components
Offer each kind with the options you found, and put the admin's pick into the configuration with its recipe in `change.md`. You don't
deploy them; the handoff does. Nothing here is chosen unless the admin says so.

| Kind | Options | Default | Recipe |
|---|---|---|---|
| MCP servers | the list in `change.md`, "MCP servers": the `system.ai` ones and the admin's own schemas' | the kit's default (Part B) | `change.md`, "MCP servers" |
| Model services | the kit's three, or a new governed service on a backing model you checked (`registered-models get`) | the kit's three | `change.md`, "Add a governed model" |
| Skills | a skill version folder under `skills/` (the admin's own) | none now | `change.md`, "Skills" |
| External providers | needs a spike first; not tested by the kit | none | `change.md`, "External providers" |

### Part D: steps only a person can do
Show the rows of "Things only a person can do" (SKILL.md) that the chosen options need, with their click paths and whether the kit tested
them. The required ones: the Enhanced Unity Gateway preview and the trace table (quickstart step 1), the `admins` membership and the
`cap-eval` Manager role. Ask when the admin will do each one. Budgets, `system.ai` limits and the usage dashboard are optional.

## 3. Plan
Before anything is created, show one summary built from the answers: what the install creates, what it changes workspace-wide, what it
costs while installed (the quickstart's sections of those names, narrowed to the choices), the steps the admin will run and why they're
theirs, the UI and higher-rights steps still open, what's untested, and the Defaulted table so far. Get one yes for the plan. Each step
below still gets its own yes.

## 4. Apply
Each step runs the loop. The quickstart has its commands, Done-when block and Check; here are the agent's parts.

**Step 0, values.** Write `~/cap-values.sh` after a yes (outside the repository). Its Done-when block is quickstart step 0's.

**Step 1, service principals.** After a yes, run the `create` loop as the admin's profile, with the optional principals the answers need,
and the block that appends their IDs to the values file. Then:
- **The admins membership and the Manager role** are the admin's UI steps (Part D). Their Done-when lines check them by ID.
- **The catalog grant:** you, if `databricks catalogs get $KIT_CATALOG -p P` shows the admin as owner or they hold `MANAGE`. Otherwise
  prepare it for the owner or a metastore admin.
- **The system-schema grants:** only if pre-flight check 8 printed `false`; prepare them for a metastore admin.
- **The trace table:** if check 14 printed `not set up`, prepare the preview (an account admin) and the setup (a metastore admin) as
  handoffs. If its `account users` line printed `false`, prepare the grant for the table's owner or a metastore admin. Step 4 fails on
  the session views without it. Who else reads the table is the owner's call.
- **`cap-ci`'s secret:** a handoff. The admin mints it with step 1's command (explicit lifetime, `--lifetime 7776000s`) and keeps it.
  Show the "How the `cap-ci` secret works" box of quickstart step 1 at this first handoff. Right after the mint, the admin lists `cap-ci`'s
  secrets: a first install has exactly one row. A second row means something else minted one: flag it now, not at step 9. Prepare the
  same for `cap-probe` when the probes are set up. Don't suggest a Unity Catalog secret for it: that's how the kit's own workspace stores
  its secrets, not the install's.

**Step 2, repository files.** Create the branch (`git switch -c install-$KIT_ENV`), then run quickstart step 2's blocks with the values file
loaded. The decisions apply as follows:
- **Harnesses:** for a harness the admin doesn't want, remove its `enabled_agents` entry and set `default_agent`. Keep its folders under
  `policies/` (the static checks read the Codex files for every environment). The kit still creates `coding_codex`, and Terraform still
  grants all three services to `KIT_DEVELOPERS`, so developers can call Codex's model with Codex off. Say so. To close it, list
  `coding_codex` in the kill switch; that also cuts `cap-probe`'s and `cap-eval`'s grants on it. Default: leave the kill switch empty and
  put the choice to the admin.
- **Models, MCP servers, skills:** `change.md`'s recipes. For MCP servers, the Codex files and the shared `requirements.toml` change too,
  and that allows the server in every environment.
- **Rate limit and alerts:** quickstart step 2 (the variables block of each target). Usage alerts stay paused unless the admin turns them on,
  and that happens after step 6's gateway call.
- **Evals:** keep the evals target even without evals; step 5 skips its deploy.
- **Commit:** run the static checks, show `git status --short` (the new environment's files are untracked, so `git diff --stat` misses
  them) and the main changes, and ask to commit. The commit comes before step 3: the deploys read the working tree, but the branch is the
  record of what was applied. Stage by name. With `KIT_CI=github`, also make the workflow edits in quickstart step 2's "CI" list:
  each workflow's deploy must pass `-t $KIT_ENV`, because without it `bundles.yml` deploys `dev`. The repository secrets and the runner
  are a handoff to whoever administers the repository.

**Step 3, `bundles/core` and `bundles/admin`.** Blocks in the cap-ci terminal, in this order (SKILL rule 7): core's `validate --strict`
and `plan`, saved to `$KIT_OUT/plan-core-$KIT_ENV.txt`; the handoff says "Stop here and tell me", and you read that plan. Then core's
`deploy`. Only then the command center's `validate --strict` and `plan`, since its target looks up the `cap-evals` warehouse that core
creates (skip the command center without it); again "Stop here and tell me". Then its `deploy` and `bundle run cap_admin`. Each deploy
sits in its own block, after its plan. You stop on any delete or recreate in a plan, and explain the rest. The worst cases are a schema,
the `harbor_runs` volume (eval history), the `cap-tfstate` project, and the app (a recreate gives it a new service principal). Output goes
to `$KIT_OUT/step3-output.txt`. Check with quickstart step 3's Done-when (the services' owner is `effective_owner`, which must be
`cap-ci`'s application ID: an owner can't be changed later, gap 46) and `databricks apps get cap-admin -p P -o json | jq -r '.app_status.state,
.url'`. Step 4 looks the app up by name, so it has to exist first.

**Step 4, Terraform.** If pre-flight check 6 found a published config, save it first (a read, as the admin's profile):
`databricks api get /api/ai-gateway/v2/coding-agent-configs -p P -o json > ~/coding-agent-config-before.json` (quickstart step 4's path, which
its import line reads). Hand over step 4's block, with the import lines uncommented if a config was saved, ending at `plan -out` (to
`~/cap-tfplan`, outside the repository) and a `show` into `~/cap-tfplan.txt`. Then read the plan, and write the summary to `.kit-admin/`. List:
- what it creates, and the coding-agent config it publishes (after an import, what it replaces; the config overwrite after an import is
  untested);
- every `delete` or replacement;
- the rule set takeover: `databricks_access_control_rule_set.eval` shows as "will be created", but it replaces an existing rule set and
  removes whoever held the Manager role. Say so before the apply.

After the admin applies and the second plan exits 0: run the drift check (`operate.md`), `databricks tables get $KIT_CATALOG.cap_obs.gateway_requests -p P`,
and, with the command center, `databricks grants get schema $KIT_CATALOG.cap_gateway -p P -o json`, which lists the app's principal with
`USE_SCHEMA` and `READ_METADATA`. Then, if `KIT_DEVELOPERS` includes the admin, check what developer machines will install: the
`clients/install.sh` and `client.json` files in `cap_gateway.clients` (quickstart step 8). Last, the secret-expiry records: prepare one
`INSERT` per secret from step 1's `list` output (IDs and dates only, no secret values); the admin runs it, or you do after a yes as the
admin's profile. Confirm with `SELECT principal_name, expire_time FROM $KIT_CATALOG.cap_obs.secret_expiry`.

**Step 5, telemetry and evals.** Both bundles follow core, so one plan block covers them: `validate --strict` and `plan` for the telemetry
bundle, and for the evals bundle only with `KIT_EVALS=yes`, saved to `$KIT_OUT/plan-<bundle>-$KIT_ENV.txt`. Then "Stop here and tell
me": you read the plans. Then each deploy in its own block. Output to `$KIT_OUT/step5-output.txt`. Check with quickstart step 5's Check
(alert and Job counts, the Job's `run_as` through `jobs get`, the dashboards).

**Step 6, check it works.** Each one runs after a yes, once step 5 has deployed what it uses:
- the gateway call in step 6, if `KIT_DEVELOPERS` includes the admin (a fraction of a cent);
- with evals, the oracle run, which spends no model tokens: `databricks jobs run-now --json "{\"job_id\": <id>, \"job_parameters\":
  {\"suite\": \"suites/customer.yaml\", \"agent\": \"oracle\", \"attempts\": \"1\"}}" --no-wait -p P`, with the ID from `databricks jobs list
  --name cap-harbor-regression -p P`. Follow it with `databricks jobs get-run`, then check `$KIT_CATALOG.cap_evals.harbor_trials` for reward
  1 on every trial (quickstart step 6's query). A `sandbox_failed` trial is excluded, not failed. The oracle needs no task images,
  but its trials download their repository from GitHub, so Sandboxes need outbound access. Then the same oracle check on the default
  suite (`suite=suites/calibrated.yaml`), whose trials replay their tasks' Dockerfiles and need the Ubuntu package archive. Once both pass,
  offer to unpause the nightly run and the after-change run (`change.md`, "the nightly run and the after-change run");
- the gateway row in `$KIT_CATALOG.cap_obs.gateway_daily`: check once, about 25 minutes after the call. Don't poll;
- sessions: after a real `ug claude` or `ug codex` session, `cap_obs.agent_sessions` (about 25 minutes, up to an hour on a new trace
  table). `cap-session-review` runs at 06:00 UTC and puts flagged and sampled sessions in the review queue, which `KIT_ADMIN_EMAIL` reviews,
  and those include prompts and replies;
- the command center: give the admin its URL. They open it and let it act as them once; only they can do that.
Dashboard sharing and turning on usage alerts follow quickstart step 6's text (alerts are a telemetry deploy, so a handoff).

**Step 7, task images (optional).** Offer it. The handoff goes to whoever runs the image CI: quickstart step 7. Images are pushed only
after the admin has checked them. The default suite doesn't need them; the smoke and ablation suites and the admin's own tasks with a
prebuilt `docker_image` do.

**Step 8, developer machines.** The machines are the admin's rollout (`KIT_ROLLOUT`):
- **With MDM:** the `cap-provisioning` secret is a handoff. Prepare the pinned script (step 8's download, both checksum checks and the
  one-line edit) in `.kit-admin/mdm/` (excluded from git, and never committed), and stop if a checksum fails. `UG=` must be `config/$KIT_ENV/client.json`'s
  `ug_mdm.commit`; if it isn't, stop: the checksums are for that commit, and the admin reviews the script at theirs first. List the package
  contents from step 8's table for the enabled harnesses and the chosen tiers. The admin uploads both and scopes the policy to a few pilot
  machines first. The script is written for Jamf Pro.
- **Without MDM:** nothing to upload: step 4 published the installer, `client.json` and the policy files to `cap_gateway.clients`. Write the
  developer page with the admin's values: step 8's `sed` line, with output to `.kit-admin/developers-$KIT_ENV.md`. The admin tries the
  installer on a disposable machine first (optional, after a yes; it's best effort, and quickstart step 8 says what's been tested). Don't run it
  yourself: it installs software and writes machine-wide files with `sudo`. Tell the admin what it does on every machine of the environment:
  both harnesses and both sets of policy files; the tiers in `policy_tiers`; an updater that applies later changes within 15 minutes,
  except policy files, which wait for each developer's `sudo`. It has no uninstall yet, and it overwrites existing `/etc/codex` files
  without a backup, so a machine with its own coding-agent setup needs a backup first, or the disposable machine.

**Step 9, secrets.** List each kit principal's secret expiry (metadata only, no secret): `databricks service-principal-secrets-proxy list
<SP id> -p P -o json | jq -c '.[] | {id, expire_time}'`. Give the admin the dates. Rotation is in `operate.md`.

## 5. Hand over
Write `.kit-admin/handoff-$KIT_ENV.md` with a short summary:
- what's installed (from the checks);
- what's paused (usage alerts, the nightly canary, the after-change run) and how to turn each on;
- each secret's expiry date;
- where the command center and the dashboards are;
- the UI and higher-rights steps still open, with their click paths;
- what the admin ran that the kit hasn't tested (the marks in the quickstart);
- the **Noticed** list, one line each;
- later changes go through `change.md`, and removal through `operate.md`;
- the **Defaulted** table, last, with nothing after it.

## Static checks
From the repository root, run each step of `.github/workflows/config-check.yml` (MCP servers, skills and models agree across the config,
the allowlists, the Codex catalog, `bundles/core` and the Terraform values, and every copy of a client version agrees with
`config/<env>/client.json`). The upstream pin step reads public sources on GitHub.

```bash
f=.github/workflows/config-check.yml
for i in $(seq 0 $(( $(yq '.jobs.check.steps | length' $f) - 1 ))); do
  s=$(yq -r ".jobs.check.steps[$i] | select(.id != \"kit-fixture\") | .run // \"\"" $f)
  [ -z "$s" ] || bash --noprofile --norc -eo pipefail -c "$s" || echo "config-check step $i failed"
done
```

It needs `jq`, `perl`, `yq` (v4), `git`, and `curl` with GitHub access for the upstream step. Without `yq`, say so: with `KIT_CI=github`
the pull request runs the same checks. The loop skips `kit-fixture`, which runs only in the kit's own repository: don't change or refresh
the admin skills' eval tasks (`evals/harbor/tasks/components/kit-admin/`, `kit-evals/`) in an install.
