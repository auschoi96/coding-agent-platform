# Install the kit

**MVP scope (state up front):** The full governed loop (gateway, policy tiers, offline + online evals, regression gate, Command Center) is built and proved for **Claude Code**. Other `ug`-launched harnesses are governed at the gateway (`docs/harness-tiers.md`). **Codex evals are paused** (gaps 47, 64), and Unity Catalog skills require customer storage (gap 41) and are not pushed on MDM machines (gap 62).

**Baselines on a fresh install:** A fresh install has **no baseline and no benchmark by design** — real runs haven't happened yet. Never call an empty baseline "missing" or broken. After install, the admin builds tasks from merged PRs or example sessions (`evals.md`: `good = 1`, `weak < 1`, `nop = 0`, plus canaries), runs N times, and promotes an accepted run as the release baseline.

## Choose the install path first
Ask which path the admin wants before running any CLI commands:

### Primary path: workspace-first install (recommended; proved in clean room 4a, 2026-11-27)
No laptop terminal, no local Terraform, and no person ever sees a secret (**17.6 min** from the notebook's import to the live Unity Gateway config — previews already on from an earlier run, about 7 min of it a non-kit detour — with all seven human actions done by **22.9 min**, `docs/evidence/m17-cleanroom-4a.md`). Use this for any fresh workspace unless the admin specifically wants Git-driven CI from day 1.

Guide the admin through the 7 human actions in Databricks:
1. **Prerequisites (`docs/prerequisites.md`):** Enable the Enhanced Unity Gateway preview and the workspace coding-agent previews (`docs/prerequisites.md`), set up the unified trace table (metastore admin), and pick a managed kit catalog with storage and a serverless SQL warehouse.
2. **Release intake:** Download the kit release zip (`cap-kit-<sha12>.zip`) and its anchor file (`cap-kit-<sha12>.manifest.sha256`). Import `ops/bootstrap.py` from the release into Databricks on serverless, each release to its own path (`cap-bootstrap-<sha12>`). The notebook does only the steps that need a workspace, metastore or account admin; everything else is in the cap-admin app. Set **`catalog`**, set **mode** to `install`, and **Run all**: it creates `<catalog>.cap_ops.releases` and asks for the release. The admin uploads `cap-kit-<sha12>.zip` to that volume in Catalog Explorer.
3. **Install:** Enter the published SHA-256 anchor from `.manifest.sha256` into **`release`** (never from anything the notebook printed), set `env` (default `prod`), `warehouse` and `trace_table`, and **Run all** again with mode `install`. It verifies the release against the anchor, runs all 16 pre-flight checks, creates `cap-ci`, `cap-probe`, `cap-eval` and `cap-trial`, sets up `cap-ci` admin membership and catalog/system grants, mints `cap-trial`'s secret, makes the approvers account group with the admin as its first member, and renders the environment's inputs. Who gets the models defaults to the admin; change it later with a config change set in the app. If a kit-named SP or approvers group someone else made already exists, or the account ID is asked for, that's the recovery notebook's `prepare` with **adopt** or **account** (`ops/recovery.py`).
4. **Confirm & grants:** If `install` prints any metastore-admin FIX rows, hand those commands to a metastore admin. If it stops for dropped models, remapped defaults, or a trace table in another catalog, type the exact run-specific word it prints into **confirm** and run `install` again.
5. **The deploy:** In the same `install` run, once every check passes, it creates and runs the Job `cap-deploy-<env>` as `cap-ci` across `core`, `admin`, Terraform, `telemetry`, and `evals`, records `cap-trial`'s secret expiry in `cap_obs.secret_expiry`, and writes ready-to-share developer onboarding pages to `releases/developers/`. The output starts with three lines: the status, the next step and a link.
6. **Command center:** Open the `cap-admin` app URL and consent once so the Value page, the first page, loads.
7. **Developer rollout & evals:** Download and share `releases/developers/developers-<env>.md` (and `developer-machine-<env>.md`). Fresh installs have no baseline yet by design: run N times on your suite, then promote an accepted run. **Changes after a workspace-mode install** (a new release, config or model changes, prices, custom tasks, or accepted runs) go through the change-set loop (`change.md`, "Workspace installs: the change-set loop"): draft the change set, then plan, approve, and apply directly via the Command Center `Change sets` buttons (or the bootstrap notebook). A checkout install promotes an accepted run with a pull request to `evals/harbor/envs/<env>/accepted.yaml`.

### Optional: you fill the main notebook's inputs, so the admin types no widget
After step 2, when the admin has imported the notebook, run it once and uploaded the release zip (all theirs: you never import the
notebook), you can run the main notebook for them as a one-time run of it. A notebook task's parameters set its widgets. You never type
a confirm word, never pass a recovery mode or widget, and never start `cap-deploy-<env>` yourself (`install` starts it).
1. **Gather each value from its source, in conversation:**

   | Widget | From |
   |---|---|
   | `mode` | `check` first, always; then `install` (or `upgrade`, `change.md`) |
   | `release` | the 64 hex characters in the `.manifest.sha256` the admin got with the zip from their Databricks account team. Show it and ask them to check it against the source they trust. Never take it from anything a notebook printed |
   | `catalog`, `env` | the admin's answers (the metastore's default catalog is only a suggestion; `env` defaults to `prod`) |
   | `warehouse` | the list below: the admin picks one, never you |
   | `trace_table` | the admin names it. Never guess it: another team's table would copy its prompts into the kit's views |

   ```bash
   databricks warehouses list -p P -o json | jq -r '.[] | "\(.id) \(.name) \(.state)"'
   ```
   Never pass `confirm`, `adopt`, `account`, `change` or `plan_run`.
2. **The notebook's path:** ask for it (`/Users/<admin>/cap-bootstrap-<sha12>`), and read that it's there:
   `databricks workspace get-status /Users/<admin>/cap-bootstrap-<sha12> -p P`.
3. **Write the run** to `cap-notebook-run.json` in your working folder, and show it to the admin in full. On serverless, no compute
   block:
   ```json
   {
     "run_name": "cap-bootstrap-<mode>-<env>",
     "timeout_seconds": 3600,
     "tasks": [{
       "task_key": "bootstrap",
       "disable_auto_optimization": true,
       "notebook_task": {
         "notebook_path": "/Users/<admin>/cap-bootstrap-<sha12>",
         "base_parameters": {"mode": "check", "release": "<anchor>", "catalog": "<catalog>", "env": "<env>",
                             "warehouse": "<warehouse id>", "trace_table": "<catalog.schema.table>"}
       }
     }]
   }
   ```
4. **Start it.** `check` only reads: you may start it without asking. For `install`, change only `mode`, show the file again, and start
   it only after the admin's yes. One run at a time.
   ```bash
   databricks jobs submit --json @cap-notebook-run.json --no-wait -p P -o json | jq -r .run_id
   databricks jobs get-run <run id> -p P -o json | jq -r '.status.state, .tasks[0].run_id'
   ```
   Check it once each time the admin asks, not in a loop. `databricks jobs cancel-run <run id> -p P` stops it.
5. **Read its result** once the run is `TERMINATED`. The notebook's exit value is the same JSON the admin would see:
   ```bash
   databricks jobs get-run-output <task run id> -p P -o json | jq '.notebook_output.result | fromjson | .summary'
   databricks jobs get-run-output <task run id> -p P -o json \
     | jq '[.notebook_output.result | fromjson | .rows[] | select(.result == "STOP" or .result == "FIX" or .result == "TODO")]'
   ```
   Show the admin the three lines (status, next, link) and the rows that need them. If `.notebook_output.truncated` is `true`, read
   the run's page instead. That page also records exactly which parameters the run had.
6. **Where your part ends:**
   - A stop that asks for a word: the admin opens the notebook, types the word it printed into `confirm`, and runs it there.
   - A metastore-admin FIX row: hand its command to a metastore admin.
   - NEEDS YOU on an upgrade: the change's page in cap-admin, where the admin approves and applies.

To move a *finished* install to a newer release, use the main notebook's mode `upgrade` with the release's anchor only: it stores the release, drafts the upgrade, plans it and gives the command center's link, where the admin approves and applies. You may start that run for them as above (`base_parameters`: `mode` `upgrade`, `release`, `catalog` and `env` only: the warehouse and trace table come from the applied inputs), after showing it and their yes. The rest are the recovery notebook's (`ops/recovery.py`, from the same release): to retry a *started* (incomplete) install with a newer release, use its mode `reopen`. To remove an install, use mode `remove` (dry run first, then confirm word): it deletes the bundles, Terraform, the state project, and the install record; the bootstrap's own objects are then removed by hand as `remove`'s last row lists (the four SPs, the approvers account group `cap-approvers-<workspace_id>-<env>`, `cap_ops` with its volumes `releases`, `inputs` and `changes`, and `cap_secrets`, the Job `cap-deploy-<env>`, `cap-ci`'s `admins` membership and catalog grants, and `cap-eval`'s rule set), and the published coding-agent config stays (its API has no DELETE). For model pricing (`$ per pass` in comparison tables), `prices.yaml` ships in the eval wheel, so on a workspace-mode install it changes through the change-set loop; checkout installs can run `evals/harbor/fit_prices.py` or edit `prices.yaml` manually by pull request.

---

## Second path: terminal / Git CI install (`docs/quickstart.md`, steps 1–10)
Use steps 1 to 10 below when the admin is installing from a local clone of the repository with `databricks` CLI + Terraform 1.17.x and/or GitHub Actions CI.

`docs/quickstart.md` holds every command for this path: when a step hands a block to the admin, quote the quickstart's block for it word for word in your reply (they're written to paste into bash or zsh as they are), and fill only what the block says to fill. This file adds the questions, their order, who runs each step, and the checks that differ from the quickstart's.

`P` below is the admin's profile. Each of your own shell commands starts fresh, so source the values file in the same command (`source ~/cap-values.sh && …`).

## 1. Assess (read-only)
1. **Repository.** You're at the root of the admin's clone (`docs/quickstart.md` exists). Note the branch and `git status --short`. The
   install's files go on a new branch, so uncommitted work elsewhere is the admin's to keep or set aside.
2. **Tools.** `databricks version` (1.26 or later, the latest release), `terraform version` (1.17.x), `jq`, `perl`, `yq` (v4) and `python3`. Name what's
   missing and where its pin is (`docs/toolchain.md`); don't install system tools. If `terraform` isn't 1.17.x, `which -a terraform` may
   show a shim ahead of the real one: find the 1.17.x copy and tell the admin to put its folder first on `PATH` in the cap-ci terminal.
3. **Profile.** Ask for it (`SKILL.md` rule 1). Read the host without credentials: `databricks auth describe -p P -o json | jq -r
   .details.host`.
4. **Where the install stands.** If `~/cap-values.sh` exists, read it, then run each step's Done-when block in the quickstart with the
   admin's profile. Match service principals by application ID, not display name: `databricks service-principals get $CAP_CI_ID -p P -o
   json | jq -r .applicationId` must equal `$CAP_CI_APP_ID` (the same for `cap-probe`, `cap-eval` and `cap-trial`); two installs in one
   account can share a display name. Tell the admin where the install stands, and resume from the first step that isn't done.

## 2. The values file, then the pre-flight checks
One question per reply (a structured question tool is fine for one question with its options). For each question, show the menu with
what you found, your recommended default and "later", and say what the answer changes or costs.

| Question | Menu, from what you found | Default | Sets |
|---|---|---|---|
| Installation name | `staging` or `prod`; lowercase, never `dev` | `prod` if there's one workspace | `KIT_ENV` |
| Kit catalog | The bounded list in quickstart step 0 (managed catalogs you own or hold through a group, 20 at most; never the full `catalogs list`). Recommend one that holds nothing else. A catalog with no storage of its own (`catalogs create` without a storage root) can't hold the kit's volumes: recommend a Default Storage catalog made in Catalog Explorer, or one on an external location | none: the admin picks | `KIT_CATALOG` |
| Warehouse for usage views, dashboard, alerts | `databricks warehouses list -p P -o json \| jq -c '.[] \| {id, name, cluster_size, enable_serverless_compute, auto_stop_mins}'`. The alerts query it about 216 times a day once they're on | a 2X-Small serverless warehouse with the shortest auto-stop; while alerts stay paused, any warehouse | `KIT_WAREHOUSE_ID` |
| Admin email (alerts, dashboards, eval reviews) | a workspace user, not a group (pre-flight check 11) | the admin | `KIT_ADMIN_EMAIL` |
| Unified trace table | Pre-flight check 14 prints its name. An admin can explicitly choose `unavailable` to skip kit reads and grants. Explain that session analysis and transcript review need readable traces. Never infer this choice from a failed lookup. | none | `KIT_TRACE_TABLE` |
| Who may call the org models | an account group or a user; ask the admin to confirm an account group (a workspace profile can't check it), and whether they're in it, which the gateway check (quickstart step 6) needs | none | `KIT_DEVELOPERS` |

`KIT_REPO` is the clone's root, which you know; the kit folder isn't a choice (quickstart step 1 sets it to `cap-ci`'s home). Show the values file,
write it after a yes (no secrets in it), then run every pre-flight check in `docs/prerequisites.md` with `DATABRICKS_CONFIG_PROFILE=P`.
Report them as a table: check, result, and for each wrong answer the fix and who makes it (the document's table). A missing preview,
catalog, Lakebase or admin right stops the install until fixed. A missing model or Sandboxes changes the next section's menus.

## 3. What developers get, their components, the person-only steps; the plan
### Part B: what developers get
| Topic | Menu, from what you found | Default | Lands in |
|---|---|---|---|
| Harnesses | Claude Code, Codex or both, and which `ug` starts by default | both; Claude Code default | `enabled_agents`, `default_agent` in `config/$KIT_ENV/coding-agent-config.json` |
| Models | Each org service's backing model and fallback: `coding_default` (Claude Code's main model), `coding_fast` (its small model), `coding_codex` (Codex). Menus: `change.md`, "See what's available" | the kit's, when pre-flight check 4 found them (Sonnet 5.5 with Sonnet 5; Haiku 5.5 with Sonnet 5, since Haiku 4.5 refuses adaptive thinking; GPT-6.2 Sol with GPT-6.1 Sol) | `bundles/core/resources/model_services.yml`, the labels in the Claude drop-in and the Codex catalog |
| Rate limit | Requests per user per minute, per service | 120 | `user_requests_per_minute` (`bundles/core` target) |
| More models | Extra services, for example an Opus for Claude Code. Without one, quickstart step 2's strip block points Claude Code's Opus default at `coding_default`: say so. One is two halves (`change.md`, "Add a governed model"): its service goes into the repository-files commit and deploys with core; its grant and client lists go into a second commit before Terraform | none | `bundles/core/resources/model_services_$KIT_ENV.yml`, then `kit.yaml` and the client lists |
| Direct `system.ai` calls | pre-flight check 5 | not during the install: a metastore admin's job (playbook section 3). If check 5 printed `true`, say what it means: anyone can call `system.ai` models past the kill switch and the kit's limits | a prepared plan for the metastore admin |
| MCP servers | `change.md`, "MCP servers": `system.ai.genie_one_mcp` when pre-flight check 12 finds it; the others from the same list. Say which are third-party connectors that each developer signs in to, and that every server's tools load into every session | Genie One, if found | the config and the allowlists, for every harness's files, even a disabled one |
| Skills | `change.md`, "Skills" | none now: publishing needs customer storage (gap 41), and MDM machines get no skills (gap 62) | later: `change.md` |
| Policy tiers | standard for everyone (always); strict for whom; MLflow tracing of Claude Code sessions (prompts and replies in full) | standard only | `client.json`'s `policy_tiers` (without MDM); tracing also needs Terraform values (`change.md`) |
| Command center | the `cap-admin` Databricks App (`bundles/admin`): monitoring pages read with the admin's own rights, governed change sets, Benchmarks drafting, and an approver-only in-app assistant (`cap_gateway.cap_assistant`, 30 req/min/user, pay-per-token when used, kill-switchable independently). Its compute runs while it's started (quickstart, "What it costs") | yes | `admin_app_name` in `kit.yaml`, the `bundles/admin` target |
| Usage alerts | on now or later. About 146 DBU a day on a Small warehouse in the kit's own workspace | later: they ship paused | `alert_pause_status` (`bundles.telemetry` in `kit.yaml`) |
| The eval layer | Whether to deploy `bundles/evals` at all. It needs Sandboxes (pre-flight check 10). Say now that install step 8 builds a suite from the organization's own work with them, and that the nightly and after-change runs ship paused: turning them on is a choice at the end of step 8, with its cost | on if check 10 answers | `KIT_EVALS` |
| Task images | your own eval task images | no (needs `cap-image-publisher`, a runner, Artifact Registry; versions can't be deleted) | quickstart step 7 |
| Rollout | MDM (macOS), or without MDM the kit's installer (macOS and Linux) | the admin's | `KIT_ROLLOUT`; quickstart step 8 |
| Client versions | the versions in `config/$KIT_ENV/client.json`, which quickstart step 2 brings: the versions the kit tested | the kit's; another version is a change after the install | `client.json` |
| CI | GitHub Actions now, or later (quickstart steps 3 to 5 from the admin's machine first) | later | `KIT_CI` |

Don't fold questions with a cost or a lasting effect into one "accept the defaults": ask models, MCP servers, the command center, the
eval layer and rollout each on their own. The rest may go as one summary with its defaults, and each goes into the **Defaulted** table.

`model_services.yml` is shared by every environment. If another environment is installed, changing a backing model there changes it
too at its next deploy: say so, and offer a new service for this environment only (`change.md`).

### Part C: their own components
Offer each kind with the options you found; put the admin's pick into the configuration with its recipe in `change.md`. Nothing here is
chosen unless the admin says so.

| Kind | Options | Default | Recipe |
|---|---|---|---|
| MCP servers | the `system.ai` ones and the admin's own schemas' (`change.md`, "MCP servers") | the kit's default (Part B) | `change.md`, "MCP servers" |
| Model services | the kit's three, or a new governed service on a backing model you checked (`registered-models get`) | the kit's three | `change.md`, "Add a governed model" |
| Skills | a skill version folder under `skills/` (the admin's own) | none now | `change.md`, "Skills" |
| External providers | needs a spike first; not tested by the kit | none | `change.md`, "External providers" |

### Part D: steps only a person can do
Show the rows of "Things only a person can do" (`SKILL.md`) that the chosen options need, with their click paths and whether the kit
tested them. Required: the Enhanced Unity Gateway preview and the trace table (quickstart step 1), the `admins` membership and the
`cap-eval` Manager role. Ask when the admin will do each one.

### The plan
Before anything is created, print one summary built from the answers: what the install creates, what it changes workspace-wide, what it
costs while installed (the quickstart's sections of those names, narrowed to the choices), the steps the admin will run and why they're
theirs, the UI and higher-rights steps still open, what's untested, and the Defaulted table so far. One yes for the plan; each step below
still gets its own yes.

## 4. Service principals (quickstart step 1)
After a yes, run step 1's `create` block as the admin's profile, with the optional principals the answers need. Then:
- **The `admins` membership and the Manager role** are the admin's UI steps, with their click paths. Their Done-when lines check them by
  ID.
- **The catalog grant:** you, if `databricks catalogs get $KIT_CATALOG -p P` shows the admin as owner or they hold `MANAGE`. Otherwise
  prepare it for the owner or a metastore admin.
- **The system-schema grants:** only if pre-flight check 8 printed `false`; prepare them for a metastore admin.
- **The trace table:** if check 14 printed `not set up`, prepare the preview (an account admin) and the setup (a metastore admin). If its
  `account users` line printed `false`, prepare the grant for the table's owner or a metastore admin.
- **`cap-ci`'s secret:** ask where the admin keeps secrets (a password manager, the macOS Keychain, a CI secret store), then give step 1's
  mint block for that choice, word for word, and the "How the `cap-ci` secret works" box. Right after the mint the `list` must show
  exactly one row; a second row means something else minted one: say so now, not at step 9.
- **`cap-trial`'s secret:** the admin's step, never yours. Give step 1's `cap_secrets` block word for word: it creates the schema the
  admin owns, pipes the new secret straight into Unity Catalog and grants `cap-eval` `USE_SCHEMA` and `READ_SECRET`. Its Done-when
  line checks the grant.
- **The approvers group:** after a yes, run step 1's group block as the admin's profile. It creates the account group
  `cap-approvers-$KIT_WORKSPACE_ID-$KIT_ENV` with the admin as its only member and saves `CAP_APPROVERS_ID`. Step 4's apply grants it
  the approvals table, so it must exist first.
  - If the first command fails with a permission error, prepare the account-admin path that step 1 gives: an account admin creates
    it, adds the admin, and gives them Manage on it. On "already exists", step 1's lookup finds its ID, if it's this install's.
    (Prepare's adopt rule, empty with Manage for the admin only, is the workspace-first path's, where prepare adds the admin itself.)
  - Then check its Done-when line. Approval is single-person for now (gap 83): say so.

## 5. Repository files (quickstart step 2)
Create the branch (`git switch -c install-$KIT_ENV`), then run quickstart step 2's blocks (they're yours: repository edits after a yes) with the
values file loaded. The choices apply as follows:
- **Harnesses:** for a harness the admin doesn't want, remove its `enabled_agents` entry and set `default_agent`. Keep its folders under
  `policies/` (the static checks read the Codex files for every environment). The kit still creates `coding_codex`, and Terraform still
  grants it to `KIT_DEVELOPERS`: say so, and that closing it means listing it in the kill switch.
- **Models, MCP servers, skills:** `change.md`'s recipes. For MCP servers, the Codex files and the shared `requirements.toml` change too,
  which allows the server in every environment.
- **Rate limit and alerts:** a bundle variable with a default, set under `bundles.<bundle>` in `kit.yaml` (quickstart step 2). Usage
  alerts stay paused unless the admin turns them on after the checks (install step 7).
- **Evals:** keep `bundles.evals` in `kit.yaml` even without evals (the values check reads every bundle); quickstart step 5 skips its
  deploy.
- **Commit:** run the static checks, show `git status --short` and the main changes, and ask to commit. Stage by name. With
  `KIT_CI=github`, also make the workflow edits in quickstart step 2's "CI" list (`bundles.yml`'s `KIT_ENVIRONMENT` among them); the repository
  secrets and the runner go to whoever administers the repository.

## 6. Deploys (quickstart steps 3 to 5), in the admin's cap-ci terminal
Every block here is the admin's (`SKILL.md` rule 5), and every reply that hands one over shows it. In order:
1. **The cap-ci terminal:** quickstart step 3's setup blocks for where the admin keeps the secret: both blocks when it's pasted (the
   first ends at `read -rs`), the one block with the Keychain. The last line must print `cap-ci`.
2. **Core:** quickstart step 3's validate-and-plan block. Read `$KIT_OUT/plan-core-$KIT_ENV.txt`: a first install only creates; stop on any delete
   or recreate. Then core's deploy block, which also prints whether `cap-ci` owns each service (all `true`: an owner can't change, gap 46).
3. **The command center** (skip it if the admin said no): its validate-and-plan block, read the plan, then its deploy-and-run block.
   Check: `databricks apps get cap-admin -p P -o json | jq -r '.app_status.state, .url'` prints `RUNNING` and the URL.
4. **Terraform** (quickstart step 4): if pre-flight check 6 found a published config, first save it yourself (a read, as the admin's profile:
   `databricks api get /api/ai-gateway/v2/coding-agent-configs -p P -o json > ~/coding-agent-config-before.json`), then the import block
   goes between init and plan. Hand over the init block, then the plan block. Read `~/cap-tfplan.txt` and write a summary to
   `.kit-admin/`: what it creates, the coding-agent config it publishes (after an import, what it replaces), every delete or replacement,
   and the rule set takeover (`databricks_access_control_rule_set.eval` shows as "will be created", but it replaces the existing rule set
   and removes whoever held the Manager role: say so before the apply). Then the apply block; its second plan must exit 0. Then the
   `USE CATALOG` block after it. Terraform doesn't grant that, because a Terraform grant on the admin's catalog would replace what each
   principal already holds there. The block only adds, and each principal's line must say it has or was granted `USE CATALOG`.
5. **After Terraform:** the drift check (`operate.md`); `databricks tables get $KIT_CATALOG.cap_obs.gateway_requests -p P`; with the command
   center, `databricks grants get schema $KIT_CATALOG.cap_gateway -p P -o json` lists the app's principal with `USE_SCHEMA` and
   `READ_METADATA`; if `KIT_DEVELOPERS` includes the admin, the `clients/install.sh` and `client.json` files in `cap_gateway.clients`.
   Then the secret-expiry records: prepare one `INSERT` per secret from quickstart step 1's `list` (quickstart section 9; IDs and dates only), and run
   it after a yes as the admin's profile. Confirm with `SELECT principal_name, expire_time FROM $KIT_CATALOG.cap_obs.secret_expiry`.
6. **Telemetry and evals** (quickstart step 5): one validate-and-plan block for both (the evals lines only with `KIT_EVALS=yes`); read both plans;
   then each deploy in its own block. Check with quickstart step 5's Done when (alert and Job counts, the Job's `run_as`, the dashboards).

## 7. Check it works (quickstart step 6)
Each after a yes, once install step 6 has deployed what it uses:
- **The gateway call,** if `KIT_DEVELOPERS` includes the admin (a fraction of a cent).
- **The eval smoke run** (with evals; no model tokens): the oracle on `suites/smoke.yaml`, one kit task whose sandbox replays a plain
  Ubuntu Dockerfile. Start it yourself as the admin's profile (`evals-reference.md`, "Prove", with that suite), check it once when it's
  done, and read `harbor_trials` for reward 1. If it fails, say what failed in one line, look it up in `docs/gaps.md` and `operate.md`,
  "When something breaks", and give the documented fix. When the smoke run passes, offer the default suite's oracle too (quickstart
  step 6: no model tokens, about an hour; carry on with install step 8 meanwhile). Install step 8 still runs after a failed smoke run: its steps 1 to 5 (explain, interview, propose,
  build) need no working eval run; only proving, calibrating and deploying the suite wait for the fix.
- **The gateway row** in `$KIT_CATALOG.cap_obs.gateway_daily`: check once, about 25 minutes after the call. Don't poll.
- **Sessions,** after a real `ug claude` or `ug codex` session: `cap_obs.agent_sessions` (about 25 minutes, up to an hour on a new trace
  table). `cap-session-review` runs at 06:00 UTC and puts flagged and sampled sessions in the review queue, which `KIT_ADMIN_EMAIL`
  reviews; those include prompts and replies.
- **The command center:** give the admin its URL; they open it and let it act as them once.
Dashboard sharing and turning on usage alerts follow quickstart step 6's text (alerts are a telemetry deploy, so a handoff).

## 8. Evals for the organization's own work
`evals.md`, from its step 1. It's part of the install: start it here, and let the admin choose "later" there, not you.

## 9. Developer machines and secrets (quickstart steps 7 to 9)
- **Task images (optional, quickstart step 7).** Offer it only if install step 8 picked tasks that need images. The handoff goes to whoever runs the image CI.
- **With MDM:** the `cap-provisioning` secret is a handoff. Prepare the pinned script (quickstart step 8's download, both checksum checks and the
  one-line edit) in `.kit-admin/mdm/`, and stop if a checksum fails. `UG=` must be `config/$KIT_ENV/client.json`'s `ug_mdm.commit`. List
  the package contents from quickstart step 8's table for the enabled harnesses and the chosen tiers. The admin uploads both and scopes the policy to
  a few pilot machines first. The script is written for Jamf Pro.
- **Without MDM:** quickstart step 4 published the installer, `client.json` and the policy files to `cap_gateway.clients`. Write the
  developer page with quickstart step 8's `sed` line, into `.kit-admin/developers-$KIT_ENV.md`. Don't run the installer yourself. Tell the admin what it does on
  every machine: both harnesses per user, the kit's `ug` launcher, which applies a changed config or pins before each launch, and an
  updater that applies them within 15 minutes; nothing machine-wide, so the policy is advisory there (no MCP allowlist or policy tier
  on the machine; `docs/developer-machine.md`). It has an uninstall, but it's tested on Linux only: the admin tries it first on a
  machine without another coding-agent setup.
- **Secrets (quickstart step 9):** list each kit principal's secret expiry (metadata only): `databricks service-principal-secrets-proxy list <SP id>
  -p P -o json | jq -c '.[] | {id, expire_time}'`. Give the admin the dates. Rotation is in `operate.md`.

## 10. Hand over
Print the summary in the reply, and write the same to `.kit-admin/handoff-$KIT_ENV.md`:
- what's installed (from the checks), and where the command center and the dashboards are;
- the evals: the suite in use, whether it's the organization's own or the default, and whether the nightly and after-change runs are on;
- what's paused and how to turn each on (usage alerts, the eval runs), with the cost;
- each secret's expiry date;
- the open list: deferred topics and what each limits, and the UI and higher-rights steps still open, with their click paths;
- what the admin ran that the kit hasn't tested (the marks in the quickstart);
- the **Noticed** list, one line each;
- later changes go through `change.md`, eval changes through `evals-adjust.md`, removal through `operate.md`;
- the **Defaulted** table, last, with nothing after it.

## Static checks
From the repository root, run each step of `.github/workflows/config-check.yml`: MCP servers, skills and models agree across the config,
the allowlists, the Codex catalog, `bundles/core` and the Terraform values, and every copy of a client version agrees with
`config/<env>/client.json`. The upstream pin step reads public sources on GitHub.

```bash
f=.github/workflows/config-check.yml
for i in $(seq 0 $(( $(yq '.jobs.check.steps | length' $f) - 1 ))); do
  s=$(yq -r ".jobs.check.steps[$i].run // \"\"" $f)
  [ -z "$s" ] || bash --noprofile --norc -eo pipefail -c "$s" || echo "config-check step $i failed"
done
```

It needs `jq`, `perl`, `yq` (v4), `git`, and `curl` with GitHub access for the upstream step. Without `yq`, say so: with `KIT_CI=github`
the pull request runs the same checks. Never change the kit's own test tasks (`evals/kit-tests/`) in an install.
