# Prerequisites

What your account, workspace, network and machines need before you install, from inside Databricks (`docs/start-here.md`, no terminal)
or from a Git repository and CI (`docs/quickstart.md`). Each row says whether every installation needs it (**Required**), only some
(**If …**), only the terminal and CI route (**Terminal route**), or only the optional eval layer (**Evals**). The evidence files under
`docs/evidence/` show where each one came up.

## Account and workspace

For a workspace without a readable unified trace table, explicitly choose `unavailable` in the notebook or
`trace_table: "unavailable"` under `terraform` in the values file. The notebook reports check 14 as informational.
Skip the manual trace-table commands in check 14. Session transcripts and online session review require a readable
table. Usage reporting and independent benchmark runs remain available. This setting affects kit reads only.

| Prerequisite | Scope | Why |
|---|---|---|
| A Unity Catalog workspace with serverless compute (SQL warehouse, Jobs) | Required | Everything the kit deploys is a UC object, a Job or a SQL alert; the T0 views, alerts and dashboards need a warehouse (`m1-probes-t0.md`). |
| A catalog for the kit's `cap_*` schemas, named with letters, digits and underscores only. **Choose its storage now:** UC skills can't be published from a Default Storage catalog (gap 41), and a catalog's storage can't change later, so use a managed location on your own storage if you'll roll out skills | Required | The kit creates its schemas there. Create a Default Storage catalog in Catalog Explorer; the API can't. The kit's views name the catalog in SQL unquoted, so the bootstrap and Terraform refuse any other name. |
| Unity Gateway coding-agent previews on: `unity_gateway_managed_config`, `ai_gateway_ga_ws`, `unity_ai_gateway_service_policies`, `governed_vibe_coding`, `agent_monitoring`; `genie_uc_skills` for UC skills | Required (the exact subset is not yet confirmed) | The coding-agent config, model services and service policies (`m0-dais-demo-state.md`, `m1-preflight.md`). |
| Regional `system.ai` access to GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Sol, Claude Sonnet 5.5, Sonnet 5 and Haiku 5.5 | Required | In Study Studio and general admin chat, `cap_assistant` uses GPT-6.3 Astra with high reasoning effort and no fallback. `coding_codex` uses GPT-6.2 Sol with GPT-6.1 Sol as its fallback. `coding_default` and `coding_fast` both use Sonnet 5 as their fallback. |
| Lakebase (Autoscaling) | Required, if Terraform state stays in Lakebase | `bundles/core` creates the project `cap-tfstate` that holds `infra/terraform/workspace`'s state (`m1-terraform-workspace.md`). |
| Databricks Apps, with user authorization allowed for the scopes `sql`, `ai-gateway`, `workspace.workspace:read` and `files.files` (benchmark and skill uploads) | If you deploy the command center (`bundles/admin`) | The app reads as the admin who opens it; workspace admins can restrict which scopes apps may request (`m11-command-center.md`); the in-app assistant reuses these same three scopes. |
| Customer storage (an external location) for the UC skills schemas | If you use UC skills | Skill files fail on Databricks default storage with a 501 (gap 41, `m3-codex-skills.md`). |

## People and their rights
| Prerequisite | Scope | Why |
|---|---|---|
| A workspace admin for the bootstrap, who owns the kit catalog or holds `MANAGE` on it | Required | Creates the kit's service principals, adds `cap-ci` to `admins` and grants it `USE CATALOG`, `USE SCHEMA`, `CREATE SCHEMA` and `MANAGE` on the kit catalog (quickstart step 1). A metastore admin can make the catalog grant instead. |
| Workspace admins may create account groups through the workspace, or an account admin makes the approvers group `cap-approvers-<workspace_id>-<env>` (empty, with Manage for the bootstrap's admin only) and the blind-reviewers group `cap-reviewers-<workspace_id>-<env>` (empty, with Manage for the bootstrap's admin only) | Required: install waits for it | The bootstrap's `prepare`, or quickstart step 1 on a checkout install, makes both account groups (Unity Catalog grants nothing to a workspace-local group): `cap-approvers-<workspace_id>-<env>` with you as its first member, and `cap-reviewers-<workspace_id>-<env>` empty (the running admin is never auto-added to keep human reviews blind). Terraform's first apply grants the approvers group the approvals table `cap_obs.change_approvals_v1`, benchmark drafting tables/volumes, and the in-app assistant's gateway service (`cap_gateway.cap_assistant`) and row-filtered sessions table (`cap_assistant.assistant_sessions_v1`), and grants the reviewers group `USE_CATALOG` (via `cap-deploy`), `USE_SCHEMA` on `cap_evals`, and `SELECT`/`MODIFY` on `cap_evals.faithfulness_answers` (`cap-faithfulness-sample` grants `SELECT` only on `cap_evals.faithfulness_review`), with zero grants on `faithfulness_item_meta`, `harbor_trials`, or `cap_faithfulness_hmac`. Both groups must exist first; an empty reviewers group never blocks install or upgrade. For strict blinding, add only non-admin human reviewers to `cap-reviewers-<workspace_id>-<env>`: include **no workspace admins, no `eval_readers`, and no owner of `cap_secrets`** (a reviewer who is also an `eval_reader` can still search `harbor_trials` by diff text). Non-admin reviewers also need `CAN_USE` on both the `cap-admin` app and the `cap-evals` SQL warehouse so their OBO `/review` queries run: because `command_center_group` is checked against workspace-assigned groups (and cannot name the unassigned account group `cap-reviewers-<workspace_id>-<env>`), each non-admin reviewer needs two memberships — the account group `cap-reviewers-<workspace_id>-<env>` for blind UC grants and the workspace group named in `kit.yaml`'s `command_center_group` (`command_center_group` grants `CAN_USE` on those two resources only, never `eval_readers` or admin; `bundles/core` removes warehouse grants made elsewhere). Reviewers without `eval_readers` access see `/review` and Home; analytics result pages require `eval_readers` access (intended blindness). If the account refuses group creation, `prepare` shows how to have each group made and adopt it by ID; adopting and `cap-deploy`'s apply still read the groups through the workspace, so that read must be allowed. Each plan run of a change set prints the approvers group's direct members by user name (its `card` step, which the command center checks Approve against), so anyone who can view `cap-deploy-<env>`'s runs can read who the approvers are: the Job's owner, workspace admins and the command center. Nothing else about them is printed. |
| `SELECT` for `cap-ci` on `system.ai_gateway` and `system.billing` (a metastore admin's grant, unless account users already have it: pre-flight check 8) | Required | The T0 views run with their owner's rights, and a metastore normally restricts `system` (`m1-probes-t0.md`). |
| Readers listed explicitly (Terraform `obs_readers`, `eval_readers`) | Required | Owning the catalog doesn't give read access to objects other principals own: dashboard viewers and alert owners need `SELECT` (`m1-probes-t0.md`). |
| A metastore admin removes `account users`' default `EXECUTE` on `system.ai` and grants `EXECUTE` on each backing model to the services' owner (`cap-ci`) | If model use must be limited to the org services | All account users have `EXECUTE` on `system.ai` by default; the client-side model list doesn't stop direct calls (`docs/admin-playbook.md` section 3, `m2-spend-and-model-policy.md`). |
| The admins who open the command center can read what it shows: they're in Terraform's `obs_readers` and `eval_readers`, can use `cap-evals` and open the app (workspace admins can: they hold `CAN_MANAGE` on both; for anyone else, name a workspace group in `kit.yaml`'s `command_center_group`, which gives it `CAN_USE` on both; core's deploys remove grants made elsewhere) and read access to the kit folder, and have `SELECT` on `system.lakeflow` (a metastore admin's grant, unless they already have it: pre-flight check 15) | If you deploy the command center | Every panel reads with the viewer's own rights, except the model-service table, which the app's service principal reads with Terraform's read-only grants (`m11-command-center.md`). |
| An account admin enables the "Enhanced Unity Gateway" preview | For workspace transcripts | The unified trace table needs it. No API or Terraform resource (`m5-observability-review.md`). |
| A metastore admin sets up the unified trace table (AI Gateway > Govern > Traces), and `cap-ci` can read it (`SELECT`, plus `USE CATALOG` and `USE SCHEMA`): the owner's or a metastore admin's grant, unless `account users` already read it (pre-flight check 14) | For workspace transcripts | The gateway logs every request there, and Unity Gateway managed tracing (`tracing.enabled: true`) is on by default in new installs: prompts, tool inputs/outputs, and replies are stored in this Unity Catalog table. Claude Code is traced when launched through `ug claude` (a bare `claude` isn't). For Codex, `ug configure` also points `~/.codex/config.toml` at a per-user relay service (LaunchAgent on macOS, systemd user unit on Linux, even under `UG_SKIP_OS_SETTINGS=1`), so every Codex session on the machine is traced: `ug codex`, bare `codex`, and the Codex app. The kit's session views, online evals and review, and eval dashboard session pages read it (`m13-trace-table-evals.md`). Its owner decides who else reads it and whether it gets a row filter or a retention policy; without one it grows forever. Its full name must be three parts of letters, digits and underscores, since the views name it in SQL unquoted (Terraform's `terraform.trace_table` may instead backtick a part, such as `` `my-cat` ``, but the bootstrap notebook and the quickstart's grant commands take plain names only). |
| An account admin creates the built-in Unity Gateway usage dashboard | If you want the managed dashboard | No API or Terraform resource (`m5-observability-review.md`). |
| An account admin, for SP federation (CI OIDC instead of stored secrets), account groups and budgets | If you want those | `infra/terraform/account` (budgets) is plan-and-validate only in the kit's own tests. |

## Identities and secrets
From inside Databricks, the bootstrap notebook's `install` makes the four service principals and puts `cap-trial`'s secret in Unity
Catalog itself: you create none of these. On the terminal route, the admin creates them before the first deploy (quickstart step 1).
Either way, Terraform then manages their entitlements and access.

| Prerequisite | Scope | Why |
|---|---|---|
| SP `cap-ci`: workspace admin; `USE CATALOG`, `USE SCHEMA`, `CREATE SCHEMA`, `MANAGE` on the kit catalog; `SELECT` on `system.ai_gateway` and `system.billing` | Required | Deploys every bundle and Terraform, so it owns the schemas, the model services and the state project. A model service's owner can never be changed and the service runs with its owner's rights (gap 46): create `cap-ci` as an identity your account policy won't delete. |
| SP `cap-probe` | Required | Calls the gateway like a developer for the scheduled probes and policy checks (consumer entitlement and `EXECUTE` from Terraform). |
| SP `cap-eval` | Evals | Runs the Harbor eval Jobs. Terraform gives it workspace and SQL access (MLflow's UC trace path uses the Warehouses API) and its grants. |
| SP `cap-trial` | Evals | The identity eval trials and their Sandboxes run as, because a Sandbox carries its creator's credential (gap 76). Terraform gives it workspace access (the Sandbox API refuses consumers), SQL access, `EXECUTE` on the org services, read on the task images and the SQL MCP eval's fixture view, and `bundles/core` `CAN USE` on the `cap-evals` warehouse; nothing else. |
| `cap-trial`'s OAuth secret in a Unity Catalog secret, in a schema the admin owns, with `USE SCHEMA` on the schema and `READ SECRET` on the secret for `cap-eval` | Evals | The eval Jobs read it to create trials' Sandboxes as `cap-trial`; it never enters a Sandbox (`docs/quickstart.md` step 1). `cap-ci` gets no rights on that schema. |
| Blind-review HMAC secret (`<catalog>.cap_secrets.cap_faithfulness_hmac`, random 32 bytes) in the same `cap_secrets` schema, with `READ SECRET` for `cap-eval` only | Evals | `cap-faithfulness-sample` and `gate.py` key blind `sample_key` hashes with it so reviewers cannot reverse a key to a `trial_id`; the bootstrap notebook mints it automatically (or quickstart step 1 on the terminal route). |
| SP `cap-image-publisher` | Evals, with custom task images | Pushes `-sandbox` images to Artifact Registry (`m1-harbor-on-databricks.md`). |
| OAuth secrets for `cap-ci` and `cap-probe` in your CI's secret store, rotated before they expire | Terminal route, unless you use federation | CI and probes. UC secrets can't bootstrap an external runner (gap 25). |
| The account ID | Required | Names the SP rule sets (Terraform `account_id`); a workspace admin can read it from the account console or `system.access.audit`. |

## CI
Only for the terminal route: an install from inside Databricks runs everything in Databricks and needs no CI runner.

| Prerequisite | Scope | Why |
|---|---|---|
| A runner that can reach the workspace | If your workspace has an IP access list or Private Link | Hosted runners are then blocked (gap 28, `m0-runner-reachability.md`). |
| Docker on the runner, plus `jq`, `curl`, `git` and `python3` 3.9 or later (the evals deploy builds the eval Jobs' wheel there) | Terminal route | The Terraform actions are container actions; the probes build `clients/Dockerfile` (`m1-probes-t0.md`). |
| Outbound access from the runner to npm, PyPI, nodejs.org, GitHub and raw.githubusercontent.com, or mirrors (`NPM_REGISTRY`, `UV_DEFAULT_INDEX`) | If your network restricts egress | The client image build and `ug`'s bootstrap fetch packages. |
| The runner reaches the workspace's Lakebase endpoint on port 5432 | If CI runs Terraform | Terraform's state is in Lakebase (`terraform-workspace.yml`'s `PG_CONN_STR`). |
| A runner that can pull the public task images and reach the workspace's Artifact Registry | Evals, with custom task images | `.github/workflows/sandbox-images.yml`. |

## Admin workstation
Only for the terminal route (and for an agent helping you, last row): an install from inside Databricks needs a browser and nothing else.

| Prerequisite | Scope | Why |
|---|---|---|
| Databricks CLI 1.26 or later (the latest release; `config/<env>/client.json` pins it), Terraform 1.17.x (`terraform init` downloads its providers from registry.terraform.io), `jq`, `perl`, `git`, `python3` 3.9 or later, bash or zsh | Terminal route | Bundle resources `model_services`, `mcp_services` and `postgres_*` need CLI 1.23; the command center's settings (`bundles/admin`, `config.env`) need 1.24, or every plan shows an app update and every deploy restarts the app (`docs/toolchain.md`). The evals deploy builds the eval Jobs' wheel with `python3` and the standard library only (`evals/harbor/build_wheel.py`, which lists files with `git`); macOS's `/usr/bin/python3` is enough. |
| Docker | If you run the client container tests | `clients/`. |
| `yq` (v4) | Terminal route | Quickstart step 2 reads `kit.yaml` with it, and `.github/workflows/config-check.yml` parses the bundle files with it; GitHub's hosted runners have it. |
| Claude Code or Codex | If an agent installs and runs the kit with you | The admin skill (`.agents/skills/kit-admin`); it runs as you, so it can do only what your profile can. |

## Developers' machines
| Prerequisite | Scope | Why |
|---|---|---|
| The managed settings installed (`managed-settings.d/` drop-ins for Claude Code, Codex's files in `/etc/codex/`): by an MDM package, or without MDM by the kit's installer | Required | The managed files are what enforce the policy tiers on a bare `claude` or `codex` (`m1-client-e2e.md`). |
| Claude Code, Codex and the Databricks CLI at the versions in `config/<env>/client.json`: in the MDM package, or without MDM from the installer | Required | `ug configure` otherwise installs the latest, and installs the Databricks CLI machine-wide (`m1-client-e2e.md`, `docs/quickstart.md` step 8). |
| **Without MDM** (`docs/developers.md`): macOS or Linux (not Windows), `curl`, `git`, `tar`, `perl`, Node.js 18 or later with `npm`, and a Databricks CLI signed in as the developer (any recent version; the installer installs the pinned one) | If you roll out without MDM | `clients/install.sh` stops without each tool. It installs everything else per user, in the developer's home folder, and writes no machine-wide file, so the policy is advisory there (`docs/developer-machine.md`). CI's test machine has only these (`clients/Dockerfile.installer`). |
| **Without MDM:** machines reach the workspace, GitHub (`github.com` and its release downloads: the Databricks CLI, and `ug`'s source), the npm registry, PyPI and, if `uv` is missing, `astral.sh`; or mirrors (`npm_config_registry`, `UV_DEFAULT_INDEX`) | If your network restricts egress | The installer downloads each pinned tool. |
| `~/.local/bin` on `PATH` | Required | The managed `apiKeyHelper` runs `ug auth-token`; without it every call fails with `ug: not found` (`m1-probes-t0.md`). |
| Per-user OAuth for people (with MDM at the first launch; without MDM `databricks auth login`, which the installer's `ug configure` uses); an SP and a bearer (`DATABRICKS_BEARER`) for headless use | Required | The CLI's `auth token` is U2M only. |
| **With MDM** (`docs/quickstart.md` step 8): macOS 12 or later in an MDM that runs a root script on a schedule (the Databricks page uses Jamf Pro) | If you roll out with MDM | `ug`'s provisioning script is macOS-only (gap 60). |
| **With MDM:** devices reach the workspace URL, PyPI (`pypi.org`, `files.pythonhosted.org`), GitHub (`github.com`, `raw.githubusercontent.com`), `astral.sh` and `downloads.claude.ai`, and have the Command Line Tools (or may install them, about 1 GB) | If you roll out with MDM | The script installs `uv`, a Python and `ug` from git, and Claude Code and Codex when missing (`ug` `scripts/mdm/macos-setup.md`). |
| **With MDM:** the `cap-provisioning` SP (step 1) with a secret limited to `ai-gateway:read` and `unity-catalog:read` | If you roll out with MDM | `ug configure` reads the config and lists models with it; the read scopes can't call a model (403, `m7-mdm-rollout.md`). |

## Eval layer
| Prerequisite | Scope | Why |
|---|---|---|
| A region with Databricks Sandboxes | Evals | Each Harbor trial runs in its own sandbox (`m1-harbor-on-databricks.md`). |
| Artifact Registry and Databricks Container Services enabled | Evals, with custom task images | Custom sandbox images failed with "not enabled in this region" until both were on (`m1-harbor-on-databricks.md`). |
| Serverless Jobs that can install from PyPI and GitHub (`harbor` installs from a git commit on github.com; `litellm`, `ruff`, `bandit`, `detect-secrets`, `databricks-agents`, `mlflow` from PyPI), and Sandboxes that reach github.com, codeload.github.com and the Ubuntu package archive (the default and smoke suites replay each task's Dockerfile, which runs `apt-get`; tasks from pull requests download their repository and install packages when a trial starts; a blocked download makes the trial `sandbox_failed`, excluded rather than failed) | Evals (a proxy or mirror if egress is restricted; a PyPI mirror can't serve the git install) | The eval Jobs' environments (`m6-quality.md`, `m6-integrity.md`). |
| MLflow Review Queues (`/api/2.0/managed-evals`, the Reviews page) | Evals | The `review` task's queue `integrity-review`; the MLflow API is experimental (`m6-integrity.md`). |
| Reviewers (`integrity_reviewers`) also listed in Terraform `eval_readers` | Evals | They need `USE_CATALOG` and `USE_SCHEMA` on `cap_evals`; without the dataset grant the Reviews page shows PERMISSION_DENIED (gap 53). |
| Budget for the nightly canary | Evals | The Claude Code eval Job runs nightly with 5 attempts per task: about $4.30 a night at list price on the default suite (calibration of 2026-11-17), plus about an hour of serverless compute (`m15-calibration.md`); each run after an applied change costs the same. Codex evals are paused (`admin-playbook.md` section 7). |
| For tasks from your own pull requests: images with a base copy `/opt/cap-base` and its manifest `/opt/cap-base.sha256` | Evals, with from-pr tasks | The verifier's integrity check and quality export need them; they double the repository's size in the image (`docs/customer-tasks.md`). |

## Pre-flight checks
**Runs as:** your admin profile, in the terminal from quickstart step 0. **Changes, costs, undo:** nothing; every command reads, and none
starts a warehouse. **Done when:** every numbered line prints the answer its row in the table below calls good. **Do:** the block.
**Check:** the table says what each wrong answer means and who fixes it. The block works in bash and zsh and needs the Databricks CLI and
`jq`. Every output line starts with its check number, and the table below says what each one should print. The block has no
comments, so it pastes cleanly into zsh too.

```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE

echo "1. workspace admin: $(databricks current-user me -o json | jq '[.groups[]?.display] | index("admins") != null')"

for k in unity_gateway_managed_config ai_gateway_ga_ws unity_ai_gateway_service_policies governed_vibe_coding agent_monitoring genie_uc_skills; do
  echo "2. preview $k: $(databricks workspace-settings-v2 get-public-workspace-setting $k -o json | jq -c '{effective: .effective_boolean_val.value, explicit: (.boolean_val.value // "unset")}')"
done

echo "3. kit catalog: $(databricks catalogs get $KIT_CATALOG -o json | jq -c '{owner, storage_root, storage_location}')"
echo "3. schemas besides information_schema, default and the bootstrap's own: $(databricks schemas list $KIT_CATALOG -o json | jq -c --arg me "$KIT_ADMIN_EMAIL" '[.[]? | select((.name == "cap_ops" or .name == "cap_secrets") and .owner == $me | not) | .name | select(. != "information_schema" and . != "default")]')"
TC=$(databricks api get /api/ai-gateway/v2/tracing-config/workspace/$KIT_WORKSPACE_ID -o json)
echo "3. tables in default other than the trace table (0 expected): $(databricks tables list $KIT_CATALOG default -o json | jq --arg c $KIT_CATALOG --argjson t "${TC:-null}" '[.[]? | .name as $n | select(($t.enabled and $t.catalog_name == $c and $t.schema_name == "default" and ($n | startswith("\($t.table_name_prefix)_otel_"))) | not)] | length')"
echo "3. cap_* schemas besides the bootstrap's own (0 expected): $(databricks schemas list $KIT_CATALOG -o json | jq --arg me "$KIT_ADMIN_EMAIL" '[.[]? | select((.name == "cap_ops" or .name == "cap_secrets") and .owner == $me | not) | .name | select(startswith("cap_"))] | length')"

for m in claude-sonnet-5-5 claude-sonnet-5 claude-haiku-5-5 gpt-6-2-sol gpt-6-1-sol gpt-6-3-astra; do
  echo "4. $m: $(databricks registered-models get system.ai.databricks-$m -o json >/dev/null 2>&1 && echo ok || echo MISSING)"
done

echo "5. account users may call system.ai models directly: $(databricks grants get-effective schema system.ai --principal 'account users' -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("EXECUTE") != null or index("ALL_PRIVILEGES") != null')"

echo "6. Unity Gateway API answers (a number): $(databricks ai-gateway list-model-services --parent schemas/$KIT_CATALOG.information_schema -o json | jq -c length)"
echo "6. coding-agent config: $(databricks api get /api/ai-gateway/v2/coding-agent-configs -o json | jq -c 'if ((.coding_agent_configs // []) | length) == 0 then "none published" else "published: step 4 replaces it" end')"

echo "7. Lakebase projects: $(databricks postgres list-projects -o json | jq -c '[.[]?.name]')"

for s in system.ai_gateway system.billing; do
  echo "8. $s readable by account users: $(databricks grants get-effective schema $s --principal 'account users' -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("SELECT") != null or index("ALL_PRIVILEGES") != null')"
done

echo "9. IP access lists: $(databricks ip-access-lists list -o json | jq -c '[.[]? | {name: .label, type: .list_type, enabled}]')"

echo "10. Sandboxes: $(databricks sandbox list -o json 2>/dev/null | jq -c . 2>/dev/null | head -c 200)"

echo "11. users named KIT_ADMIN_EMAIL: $(databricks users list --filter "userName eq \"$KIT_ADMIN_EMAIL\"" -o json | jq length)"

echo "12. Genie MCP server: $(databricks ai-gateway get-mcp-service mcp-services/system.ai.genie_one_mcp -o json | jq -r .name)"

echo "13. SQL alerts: $(databricks alerts-v2 list-alerts -o json | jq length)"
echo "13. Genie spaces: $(databricks genie list-spaces -o json | jq '(.spaces // []) | length')"

T=$(databricks api get /api/ai-gateway/v2/tracing-config/workspace/$KIT_WORKSPACE_ID -o json | jq -r 'if .enabled then "\(.catalog_name).\(.schema_name).\(.table_name_prefix)_otel_spans" else "not set up" end')
echo "14. trace table: $T"
echo "14. table found: $(databricks tables get "$T" -o json | jq -r .full_name)"
echo "14. account users read it: $(databricks grants get-effective table "$T" --principal 'account users' -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("SELECT") != null or index("ALL_PRIVILEGES") != null')"
echo "14. cap_* schemas in its catalog ${T%%.*}: $(databricks schemas list "${T%%.*}" -o json | jq '[.[]?.name | select(startswith("cap_"))] | length')"

echo "15. apps: $(databricks apps list -o json | jq length)"
echo "15. KIT_ADMIN_EMAIL reads system.lakeflow: $(databricks grants get-effective schema system.lakeflow --principal "$KIT_ADMIN_EMAIL" -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("SELECT") != null or index("ALL_PRIVILEGES") != null')"

owner=$(databricks metastores summary -o json | jq -r .owner)
echo "16. metastore owner: $owner; you hold it: $(databricks current-user me -o json | jq -r --arg o "$owner" '(.userName == $o) or ([.groups[]?.display] | index($o) != null) or $o == "account users"')"
```

| Check | Good answer | If the answer is wrong |
|---|---|---|
| 1 | `true` | Find a workspace admin for steps 1 and 3 to 5. |
| 2 | `effective` `true` for each preview, and an `explicit` value (not `unset`) on a Beta one | Turn the preview on in the workspace's Previews page (or ask your account team). A Beta preview that reads `unset` is on by default only, so an account change can switch it off mid-deploy; turning it on there gives it a value of its own. |
| 3 | the owner and its storage; no schemas besides `information_schema` and `default`; `0` tables; `0` `cap_*` schemas. Neither line counts the bootstrap notebook's own `cap_ops` and `cap_secrets` when you (`KIT_ADMIN_EMAIL`) own them. On a re-run, the notebook also leaves out `bundles/core`'s eight schemas when `cap-ci` owns them and this environment's install record (`<kit_folder>/.cap-deploy/install.json`, which cap-deploy writes before it deploys anything) exists. The block above doesn't, so after an install its check-3 lines list those eight: expected there | An error: create the catalog, or choose another (quickstart step 0 lists the ones you own). Anything besides `information_schema` and `default` on the second line, or a table in `default` that isn't the trace table (the third line's count; a new catalog has an empty `default`), or any `cap_*` schema on the fourth: another install or other data is there, so choose a catalog that holds nothing else. Step 1 gives `cap-ci` `MANAGE` on the catalog, which lets it change any grant in it. The owner shown (or a metastore admin) makes step 1's grant. Both `null`: the catalog has no storage of its own, and the kit's volume, experiments and tables fail. Use a catalog on Default Storage or a managed location; a catalog's storage can't be changed later. |
| 4 | `ok` for each model | If GPT-6.3 Astra is `MISSING`, use a region with Astra access for the Kit Assistant. For a missing developer model, choose a compatible destination or fallback in `bundles/core/resources/model_services.yml` and update the names in `config/<env>/`. |
| 5 | informational: `true` is the default | Informational. `true` means anyone can bypass the org services by calling `system.ai` directly; `docs/admin-playbook.md` section 3 covers removing it. |
| 6 | a number, then `none published` (or `published`: see the next column) | An error: the Unity Gateway previews (check 2) aren't on. `published`: step 4 replaces the workspace's coding-agent config with the kit's, so save the current one first (`databricks api get /api/ai-gateway/v2/coding-agent-configs -o json > coding-agent-config-before.json`). After the kit's install has finished, the bootstrap notebook reads it as the install's, unless someone has published another since; the block can't tell. |
| 7 | a list | An error: no Lakebase here. The quickstart keeps Terraform state in Lakebase; another backend means editing `infra/terraform/workspace/versions.tf`. |
| 8 | `true` for both | `false`: a metastore admin grants `cap-ci` `SELECT` on both before step 4 (quickstart step 1). |
| 9 | no enabled `ALLOW` list | An `ALLOW` list: hosted runners are blocked. Use a runner inside your network, or run steps 3 to 5 from an admin machine (quickstart step 3). It doesn't block the bootstrap notebook or cap-deploy's plan, which run on serverless in the workspace, so the notebook shows it as information. |
| 10 | `null` or a list; an empty answer after the colon means an error | An error: a workspace admin turns on the "Databricks Sandboxes" preview (the workspace's Previews page), or you skip `bundles/evals` (step 5); the eval layer needs Sandboxes. |
| 11 | `1` | `0`: use an existing workspace user. Alert subscriptions, the Genie space's permission and the eval review queue all name a user; a group or mailing list fails at step 5 or in the eval Jobs. |
| 12 | its name | An error: remove `system.ai.genie_one_mcp` from `config/<env>/coding-agent-config.json` after step 2 (the client files follow it), or developers' sessions list a server that isn't there. |
| 13 | two numbers | An error: step 5's deploy fails on the alerts or the Genie space; ask your account team about the feature. |
| 14 | If importing transcripts, the table's name, then its full name again (it's there); `true` (no grant needed for `cap-ci`); `0`, or the catalog is `KIT_CATALOG` itself | `not set up`: quickstart step 1 sets the table up (an account admin's preview, then a metastore admin). An error on the second line: you can't read the table; its owner or a metastore admin grants you and `cap-ci` read (step 1). `false` on the third: the same grant for `cap-ci`. Either way, put the printed name in `KIT_TRACE_TABLE`. The kit can't install without it: step 4 creates views over it. A `cap_*` count above 0 on the fourth line, in a catalog other than `$KIT_CATALOG`, means another install's objects back this one's views and dashboards: settle with that install's owner before step 4. A trace table in `$KIT_CATALOG` itself is expected: check 3 doesn't count it, and this count is then this install's own. |
| 15 | a number, then `true` | An error on the first line: no Databricks Apps here; skip the command center (quickstart step 2 says how). `false`: a metastore admin grants `KIT_ADMIN_EMAIL` `USE_SCHEMA` and `SELECT` on `system.lakeflow` (quickstart step 6), or the command center's Job runs panels stay empty. |
| 16 | `true` means you can make step 1's grants yourself; an owner of `account users` makes every account user a metastore admin | `false`: a metastore admin makes step 1's grants (the catalog, the system schemas and the trace table), and you prepare them for that admin. `true`: you can make them yourself, the same way, as a metastore admin. |

After step 1, its Done when block repeats the checks that matter for `cap-ci` itself (its catalog, system schema and trace table grants, and
the admins and Manager lines), each matched by application ID.

## Not yet confirmed
- Which of the previews each layer actually needs.
- The maximum lifetime of an SP OAuth secret, and whether federation is the realistic default.
- The bootstrap order in `docs/quickstart.md` in a fresh workspace (the first clean-room install will check it). Until then the kit's
  own workspace hadn't exercised it: its schemas and state project were created by a person before `cap-ci` existed.
