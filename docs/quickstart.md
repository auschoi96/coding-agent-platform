# Quickstart: install the kit in your workspace

**This is the second install path: from a terminal, with the CLI and Terraform, or from your Git CI.** In a fresh workspace, start
with the workspace-first install instead: the bootstrap notebook `ops/bootstrap.py`, with no terminal and no secret a person sees
(README, "Start here"; `docs/evidence/m17-cleanroom-4a.md`). The bootstrap notebook does only the steps that need a workspace, metastore or account admin: the kit's service principals and their access, its release store, and the Job that deploys it. Everything else is in the cap-admin app. Its main modes are `check`, `install` and `upgrade`; the rest are in `ops/recovery.py`, from the same release. This page's last end-to-end run in a fresh workspace came before later
changes (one input file per environment, `config/<env>/kit.yaml`, among others), so report anything that doesn't match.

You end with the org model services behind Unity Gateway, the workspace's coding-agent config published, usage dashboards and alerts,
the policy files for developers' machines, the command center app (with governed change sets, benchmark drafting, and an approver-only in-app assistant), and (optionally) the eval Jobs. Developers then get `ug`, the
harnesses and the managed files on their machines, from your MDM or with the kit's installer (step 8).

### One-command workspace install (CLI to Serverless one-time run)
If you prefer running the workspace-first bootstrap notebook from a terminal instead of filling widgets in the Databricks UI, import `ops/bootstrap.py` from the verified release zip and submit a one-time serverless `notebook_task` run as the workspace admin (no `run_as` field, so it runs with your admin rights):

```bash
# 1. Import ops/bootstrap.py from the verified release zip to your workspace home folder:
ME=$(databricks current-user me --profile <admin-profile> -o json | jq -r .userName)
databricks workspace import "/Users/$ME/cap-bootstrap-<sha12>" \
  --file ops/bootstrap.py --format SOURCE --language PYTHON --overwrite --profile <admin-profile>

# 2. Submit a one-time serverless run (pass mode=check first, or mode=install without confirm to read the scoped confirm word;
#    always set catalog explicitly so the run never falls back to the metastore default):
PAYLOAD=$(jq -n --arg nb "/Users/$ME/cap-bootstrap-<sha12>" '{
  run_name: "cap-bootstrap-install",
  performance_target: "PERFORMANCE_OPTIMIZED",
  timeout_seconds: 1800,
  tasks: [{
    task_key: "bootstrap",
    disable_auto_optimization: true,
    notebook_task: {
      notebook_path: $nb,
      source: "WORKSPACE",
      base_parameters: {
        mode: "check",
        release: "<64-hex-anchor>",
        catalog: "<kit-catalog>",
        env: "prod",
        warehouse: "<sql-warehouse-id>",
        trace_table: "<catalog.schema.table>",
        confirm: ""
      }
    }
  }]
}')
RUN=$(databricks jobs submit --profile <admin-profile> --timeout 30m -o json --json "$PAYLOAD")
TASK_RUN_ID=$(printf '%s\n' "$RUN" | jq -r '.tasks[0].run_id')
databricks jobs get-run-output "$TASK_RUN_ID" --profile <admin-profile> -o json | jq -r '.notebook_output.result' | jq .
```

Pass 1 (`mode=check` or `mode=install` with `confirm=""`) reports every `STOP`/`FIX`/`TODO` row and the exact scoped `confirm` word; pass 2 sets `mode="install"` and `confirm="<word>"` (never auto-filled or bypassed with `yes`).

## Before you start
**You need:**
- Workspace admin rights, plus ownership of (or `MANAGE` on) the catalog the kit will use.
- On the machine you install from:
  - a clone of this repository;
  - Databricks CLI 1.26 or later, the latest release (`databricks version`);
  - `git`, and `python3` 3.9 or later: the evals deploy builds the eval Jobs' wheel with them (macOS's `/usr/bin/python3` is enough);
  - Terraform 1.17.x;
  - `jq`, `yq` (v4), `perl`, and bash or zsh;
  - a CLI profile that signs you in as that admin (`databricks auth login --host <workspace URL> --profile <name>`).

`docs/prerequisites.md` lists what the account, workspace and network need. Run every command below from the repository's root folder.

Steps 0 to 2, 6 and 8 have all five parts, in this order: **Runs as** says who runs it; **Changes, costs, undo** says what it does;
**Done when** is read-only, each line printing `true` or a value, so you (or an agent) can tell where the install stands; **Do** is the
work; **Check** says what to look at afterwards. A `false` in Done when means the step isn't finished. Steps 3 to 5 have Done when and
Check around their deploys. Sections 7, 9 and 10 are optional or upkeep and have neither.

**With an agent instead.** Open this repository in Claude Code or Codex and ask it to install the kit. Its admin skill
(`.agents/skills/kit-admin`) follows this guide: it asks for your values and decisions, runs the pre-flight checks and the steps an agent
may run, and prepares the others for you, ready to paste. Every secret, and every step that runs as `cap-ci`, stays yours.

**Staging and production.** Install the kit once per workspace from the same repository: this guide with `KIT_ENV=staging` in a staging
workspace, then again with `KIT_ENV=prod` in production. A new model, MCP server, skill or policy then goes to staging first and reaches
production in a second pull request, after its evals (`docs/admin-playbook.md` section 6). One workspace is enough to start.

**Who gets what.** `infra/terraform/workspace/README.md`, "Identities", has the full list.

| Principal | Access |
|---|---|
| `cap-ci` (you create it in step 1) | Member of the workspace `admins` group. `USE CATALOG`, `USE SCHEMA`, `CREATE SCHEMA` and `MANAGE` on the kit catalog. `SELECT` on `system.ai_gateway`, `system.billing` and the unified trace table. It deploys everything, so it owns every object below, including the Lakebase state project, where it gets `DATABRICKS_SUPERUSER`. It manages `cap-eval`'s rule set, and runs `cap-evals-on-change`, which only starts the eval Jobs. That rule set is authoritative, so the person who created `cap-eval` loses its manager role; workspace admins keep theirs. |
| `cap-probe` | Consumer entitlement. `USE CATALOG`. `EXECUTE` on the three org services. Read and write on the opt-in tracing tables. `READ VOLUME` on `cap_gateway.clients`. `USE SCHEMA` and `READ VOLUME` on the skills schemas `cap_skills_beta` and `cap_skills_stable`. |
| `cap-eval` | Workspace and SQL access. `EXECUTE` on the services. Read and write on the eval tables and the run volume. Reads `cap-trial`'s secret. `CREATE TABLE` in `cap_evals`. Reads the session and transcript views. `READ VOLUME` on `cap_gateway.clients` (a change run's deploy check reads the change manifest). Runs the eval Jobs and the daily online review. |
| `cap-trial` | Workspace and SQL access. `USE CATALOG`, `USE SCHEMA` on `cap_gateway`, `EXECUTE` on the services (the kill switch removes it), `READ VOLUME` on `cap_images`, `SELECT` on `cap_evals.eval_fixture_discounts`, `CAN USE` on the `cap-evals` warehouse. Nothing else. Eval trials run as it, so an agent under test can call the models but can't reach the kit's data (`docs/gaps.md`, gap 76). |
| `cap-provisioning` (optional, for rollout with MDM, step 8) | Workspace access only. `USE CATALOG`, `USE SCHEMA` on `cap_gateway`, `EXECUTE` on the three services. Its secret is limited to the `ai-gateway:read` and `unity-catalog:read` scopes, which can read the config and list models but can't call a model (checked: inference requests fail with 403). |
| The command center app's service principal (created with the app in step 3) | `USE CATALOG`, plus `USE SCHEMA` and `READ_METADATA` on `cap_gateway`: enough to list the org services and read who can call them, not to call them. Everything else the app reads, it reads as the admin who opens it. |
| Your developers (`KIT_DEVELOPERS`) | `USE CATALOG` (added in step 4 where it's missing, never by Terraform), `USE SCHEMA` on `cap_gateway`, `EXECUTE` on the three services, `READ VOLUME` on `cap_gateway.clients` (what their machines install, step 8), and `USE SCHEMA` and `READ VOLUME` on the skills schemas (to download published skills). The kill switch removes the `EXECUTE` grants (`docs/admin-playbook.md`). |
| Your readers (`KIT_ADMIN_EMAIL`) | `USE CATALOG` (as for developers), plus `SELECT` on the usage and session views and the eval tables (not the transcripts: Terraform `transcript_readers`, empty by default). |
| Your approvers (`cap-approvers-<workspace_id>-<env>`) | `USE CATALOG`, `USE SCHEMA` on `cap_obs` and `SELECT`/`MODIFY` on `cap_obs.change_approvals_v1` (change-set approvals); `USE SCHEMA` on `cap_evals`, `READ VOLUME` and `WRITE VOLUME` on `cap_evals.upload_inbox` (ephemeral OBO upload staging — approvers can read each other's in-flight staged uploads and abandoned ones for up to about 48 hours until daily retention sweeps them; zero grants on `cap_evals.benchmark_sessions`), `SELECT` on `cap_evals.benchmark_examples`, and `SELECT` on `cap_evals.harbor_gate_results` (to check the eval run an approval links; skipped when the group is in `eval_readers`, whose grant covers it); `SELECT`/`MODIFY` on `cap_obs.app_actions_v1` (the launch audit rows); `USE SCHEMA` on `cap_gateway` and `EXECUTE` on `cap_gateway.cap_assistant` (governed by the kill switch); `USE SCHEMA` on `cap_assistant` and `SELECT`/`MODIFY` on `cap_assistant.assistant_sessions_v1` (protected by a mandatory `owner_user = current_user()` row filter). From the bootstrap notebook, not Terraform: `USE SCHEMA` on `cap_ops` and `READ VOLUME` on its `inputs` and `changes` volumes. |
| Your blind reviewers (`cap-reviewers-<workspace_id>-<env>`) | `USE CATALOG`, `USE SCHEMA` on `cap_evals`, `SELECT` on `cap_evals.faithfulness_review` (granted by `cap-faithfulness-sample` with `REVOKE MODIFY`), and `SELECT`/`MODIFY` on `cap_evals.faithfulness_answers` (append-only OBO human review answers). Zero grants on `faithfulness_item_meta`, `harbor_trials`, or `cap_faithfulness_hmac`. Created empty (the running admin is never auto-added). For strict blinding, include **no workspace admins, no `eval_readers`, and no owner of `cap_secrets`** (an `eval_reader` can still search `harbor_trials` by diff text). Give non-admin reviewers `CAN_USE` on `cap-admin` and `cap-evals` via a workspace-assigned group in `kit.yaml`'s `command_center_group` (it cannot name the unassigned account group `cap-reviewers-<workspace_id>-<env>`, so non-admin reviewers need both memberships; `command_center_group` grants `CAN_USE` on those two resources only, never `eval_readers` or admin). Reviewers without `eval_readers` access see `/review` and Home; analytics result pages require `eval_readers` access (intended blindness). |

**What it creates:**
- In the kit catalog:
  - eight `cap_*` schemas (including `cap_assistant` for the Command Center assistant's row-filtered sessions table);
  - three developer org model services (`coding_default`, `coding_fast`, `coding_codex`), with 120 requests per user per minute each (`user_requests_per_minute` in `bundles/core`), plus an admin-only service `cap_assistant` at 30 requests per user per minute (`assistant_requests_per_minute`, granted only to `cap-approvers-<workspace_id>-<env>` and excluded from developer coding-agent configs);
  - usage views over the system tables, and session views over the unified trace table (`cap_obs.agent_sessions`; the transcripts
    in `cap_traces.agent_turns`);
  - four append-only eval tables;
  - the run volume `cap_evals.harbor_runs`, and `cap_evals.evals_code`, which holds the eval Jobs' code as one wheel (step 5);
  - two MLflow experiments, each with its own trace tables.
- A SQL warehouse `cap-evals` (2X-Small serverless).
- A Lakebase project `cap-tfstate`, which holds Terraform's state.
- A Databricks App `cap-admin`, the command center: monitoring pages for evals, deployments, models and access, the fleet and what
  changed, plus governed change-set plan/approve/apply, Benchmarks drafting, and an approver-only in-app assistant (`bundles/admin/README.md`).
- Two dashboards, ten SQL alerts, one Genie space, and six eval Jobs. The five usage alerts, the Job with a nightly schedule (`cap-harbor-regression`) and the
  change trigger (`cap-evals-on-change`) start paused, and so does the canary-missing alert, which watches the nightly canary. Once a day
  run the two other eval alerts (eval regression, eval infra errors) and the two online alerts, plus the online review
  (`cap-session-review`): four alerts in all.

`bundles/core` and Terraform create the eval objects even if you skip the eval layer; skipping it only skips step 5's second command.

**What it changes workspace-wide:**
- **The coding-agent config.** Step 4 publishes it; if the workspace already has one, you import it first and Terraform overwrites it. It's what `ug` gives every developer in the workspace: Claude Code (the default) and Codex on the org services, plus the MCP server `system.ai.genie_one_mcp`.
- **`admins` membership** for `cap-ci`.
- **Nothing else**, apart from step 1's grants on the two system schemas and the trace table if `cap-ci` needs them: no previews, IP access
  lists, network settings, metastore settings or `system.ai` grants. Session analysis requires a readable unified trace table. You can explicitly
  skip trace reads in step 1.

`cap-ci`'s OAuth secret reaches two Terraform providers: Databricks', and `magodo/restful` 0.25.2, which publishes the coding-agent config because the Databricks provider has no resource for it (gap 1).

**What it costs while installed:**
- **The warehouse you choose for `KIT_WAREHOUSE_ID`:** only the dashboard's queries while the usage alerts are paused. Turned on, the five
  alerts query it 216 times a day, every 5 to 10 minutes, so it rarely stops: in the kit's own workspace a Small serverless warehouse with
  a 10-minute auto-stop used about 146 DBU a day, almost all of it from them. If you turn them on (step 6), use a 2X-Small serverless
  warehouse with the shortest auto-stop.
- **`cap-evals`:** auto-stop after 5 minutes. It runs for eval runs and their alerts; in the kit's own workspace, with the nightly runs on, it used about 17 DBU a day.
- **`cap-tfstate`:** 0.5 to 1 CU, suspends after 5 idle minutes; about 0.1 DBU a day.
- **`cap-admin`:** the app's compute runs while it's started, at the Medium size (0.5 DBU an hour, about 12 DBU a day). Its queries run on
  `cap-evals` when someone opens it. Stop it when nobody needs it: `databricks apps stop cap-admin`.
- **The session views** parse every request's messages when they're queried: each request repeats the whole conversation, so they read
  a lot of text. They look back 30 days (Terraform `trace_view_days`). The eval dashboard's session pages and the two online alerts
  query them on `cap-evals`; the daily review reads them from its Job's serverless compute.
- **Model tokens** are billed for developer traffic and for approver requests to the Kit Assistant. In Study Studio and general admin chat, the assistant uses only GPT-6.3 Astra with high reasoning effort. Its dedicated service (`cap_gateway.cap_assistant`) has no fallback and defaults to 30 requests per minute per user. The drawer shows `cost unknown` when pricing is unavailable.
- **The nightly eval run,** once you unpause it (step 6): about $4.30 a night at list price on the default suite (`suites/calibrated.yaml`, 10 tasks × 5 attempts,
  Claude Code), plus about an hour of serverless compute. Each run after an applied change costs the same. Codex evaluations run on demand and incur separate charges when launched.

**How long it takes:** not measured yet; the first clean-room install will record it.

**How to undo it:** section 10. It deletes the eval history and the Terraform state.

## 0. Write down your values
**Runs as:** your admin profile (`KIT_PROFILE`), in your own terminal. Reads only.

**Changes, costs, undo:** writes `~/cap-values.sh`, outside the repository, and nothing in the workspace. The lookups below don't start a
warehouse. Undo: delete the file.

**Done when** (read-only):
```bash
source ~/cap-values.sh 2>/dev/null
missing=$(for v in KIT_ENV KIT_REPO KIT_HOST KIT_PROFILE KIT_CATALOG KIT_WAREHOUSE_ID KIT_WORKSPACE_ID KIT_ACCOUNT_ID KIT_ADMIN_EMAIL KIT_DEVELOPERS KIT_TRACE_TABLE; do [ -n "$(printenv "$v")" ] || echo "$v"; done)
echo "values missing: ${missing:-none}"
echo "KIT_ENV is not dev: $([ "$KIT_ENV" != dev ] && echo true || echo false)"
```

**Do.** First pick the kit catalog. These are the managed catalogs with storage that you own, or own through a group (names only, 20 at
most). A catalog someone else owns, where you hold `MANAGE`, doesn't show here: ask its owner.
```bash
me=$(databricks current-user me -o json)
databricks catalogs list -o json | jq -r --argjson me "$me" '([$me | .userName] + [$me | .groups[]?.display]) as $mine
  | .[] | select(.catalog_type == "MANAGED_CATALOG" and (.storage_root or .storage_location) and (.owner as $o | $mine | index($o) != null)) | .name' | head -20
```
Pre-flight check 3 then checks the one you choose. Create `~/cap-values.sh` in an editor with these lines. It's a file, not a block to
paste, so its comments are fine; every block from here on starts with `source ~/cap-values.sh` and works in any terminal window:

```bash
export KIT_ENV=prod                                       # a name for this installation: lowercase, no spaces, not "dev" (the kit's own)
export KIT_REPO=<this clone's full path>                  # the blocks below start with cd "$KIT_REPO"
export KIT_HOST=https://<workspace>.cloud.databricks.com   # your workspace URL, no trailing slash
export KIT_PROFILE=<your admin CLI profile>
export KIT_CATALOG=<kit catalog>                          # existing, with managed storage, ideally holding nothing else; letters, digits, _
export KIT_WAREHOUSE_ID=<SQL warehouse ID>                # for the usage views, dashboard and alerts; see the costs above
export KIT_WORKSPACE_ID=<workspace ID>                    # lookup below
export KIT_ACCOUNT_ID=<account ID>                        # lookup below
export KIT_ADMIN_EMAIL=<you@example.com>                  # an existing workspace user (not a group): alerts, dashboards, eval reviews
export KIT_DEVELOPERS=<account group or user email>       # may call the org services; include yourself to test them
export KIT_TRACE_TABLE=<catalog.schema.table>             # the unified trace table: pre-flight check 14 prints it; each part letters, digits, _
```

Load it and look up the IDs:

```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
echo "workspace ID: $(databricks metastores current -o json | jq -r .workspace_id)"
echo "warehouses:" && databricks warehouses list -o json | jq -c '.[] | {id, name}'
A=$(databricks auth describe -o json | jq -r '.details.configuration.account_id.value // empty')
[ -n "$A" ] || A=$(databricks catalogs get $KIT_CATALOG -o json | jq -r '.storage_root // .storage_location // empty' | sed -n 's#.*/uc/\([0-9a-f-]\{36\}\)/.*#\1#p')
echo "account ID: ${A:-not found}"
```

The account ID comes from your profile, or from the kit catalog's storage path (`s3://…/uc/<account ID>/…`), so no warehouse starts.
If it prints `not found`, the account console shows it in your user menu. Put it in the file, then `source ~/cap-values.sh` again.

`KIT_DEVELOPERS` must be an account-level group or a user, not a workspace-local group: Unity Catalog grants go to account principals.

**Run the pre-flight checks** in `docs/prerequisites.md` in the same terminal. They're read-only and find a missing preview, model,
Lakebase or Sandboxes before anything is created.

**Check:** the values-missing line prints `none` and `KIT_ENV is not dev` prints `true`. Otherwise edit the file and source it again.

## 1. Create the kit's service principals (workspace admin)
`cap-ci` deploys everything, so it has to exist before the first deploy, which also refers to the others
(`infra/terraform/workspace/README.md`, "Bootstrap"). Its secret is what steps 3 to 5 sign in with, so you'll meet "the cap-ci
terminal" there: a new terminal window, set up with `cap-ci`'s client ID and secret, in which every command runs as `cap-ci`.
`cap-trial` is the identity eval trials run as: Terraform lets it call the model services and nothing else, so an agent under test
can't reach the kit's data or the eval tables.

**Runs as:** your admin profile for the service principals and the reads; the workspace UI for the `admins` membership and `cap-eval`'s
Manager role; the catalog's owner or a metastore admin for any grant you don't hold (prepare it for them).

**Changes, costs, undo:** creates the service principals `cap-ci`, `cap-probe`, `cap-eval` and `cap-trial` (plus any optional ones),
appends their IDs to `~/cap-values.sh`, grants `cap-ci` four privileges on the kit catalog, adds it to `admins`, makes it a manager
of `cap-eval`, keeps `cap-trial`'s secret in a schema `cap_secrets` that you own, readable by `cap-eval`, and creates the approvers
account group `cap-approvers-$KIT_WORKSPACE_ID-$KIT_ENV` (with you in it) and the empty blind-reviewers account group
`cap-reviewers-$KIT_WORKSPACE_ID-$KIT_ENV` (without adding you). No compute runs. Undo:
`databricks service-principals delete <id>`, the grants with `"remove"` in place of `"add"`, `databricks secrets-uc delete-secret
$KIT_CATALOG.cap_secrets.cap_trial_oauth`, `databricks secrets-uc delete-secret $KIT_CATALOG.cap_secrets.cap_faithfulness_hmac` and `databricks schemas delete $KIT_CATALOG.cap_secrets`, `databricks api delete
/api/2.0/account/scim/v2/Groups/$CAP_APPROVERS_ID`, `databricks api delete /api/2.0/account/scim/v2/Groups/$CAP_REVIEWERS_ID`, and the UI changes reversed.
After step 4, `cap-eval`'s rule set belongs to Terraform, so take the Manager role back there, not in the UI.

**Done when** (read-only, your profile; each line prints `true` or a value):
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
for n in cap-ci cap-probe cap-eval cap-trial; do echo "$n: exactly one service principal: $(databricks service-principals list --filter "displayName eq \"$n\"" -o json | jq 'length == 1')"; done
echo "cap-ci's IDs in the values file: $([ -n "$CAP_CI_APP_ID" ] && [ -n "$CAP_CI_ID" ] && echo true || echo false)"
echo "KIT_FOLDER in the values file: $([ -n "$KIT_FOLDER" ] && echo true || echo false)"
echo "cap-ci's catalog privileges: $(databricks grants get-effective catalog $KIT_CATALOG --principal $CAP_CI_APP_ID -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] as $p | all(["USE_CATALOG", "USE_SCHEMA", "CREATE_SCHEMA"][]; . as $x | ($p | index($x) != null or index("ALL_PRIVILEGES") != null)) and ($p | index("MANAGE") != null)')"
for s in system.ai_gateway system.billing; do echo "cap-ci reads $s: $(databricks grants get-effective schema $s --principal $CAP_CI_APP_ID -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("SELECT") != null or index("ALL_PRIVILEGES") != null')"; done
[ "$KIT_TRACE_TABLE" = unavailable ] || echo "cap-ci reads the trace table: $(databricks grants get-effective table $KIT_TRACE_TABLE --principal $CAP_CI_APP_ID -o json | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("SELECT") != null or index("ALL_PRIVILEGES") != null')"
echo "cap-ci in admins: $(G=$(databricks groups list --filter 'displayName eq "admins"' -o json | jq -r '.[0].id'); databricks groups get "$G" -o json | jq --arg id "$CAP_CI_ID" '[.members[]?.value] | index($id) != null')"
echo "cap-ci is a Manager of cap-eval: $(databricks api get "/api/2.0/preview/accounts/access-control/rule-sets?name=accounts/$KIT_ACCOUNT_ID/servicePrincipals/$CAP_EVAL_APP_ID/ruleSets/default&etag=" -o json | jq --arg p "servicePrincipals/$CAP_CI_APP_ID" '[.grant_rules[]? | select(.role == "roles/servicePrincipal.manager") | .principals[]] | index($p) != null')"
echo "cap-eval reads cap-trial's secret: $(databricks grants get secret $KIT_CATALOG.cap_secrets.cap_trial_oauth -o json | jq --arg p "$CAP_EVAL_APP_ID" '[.privilege_assignments[]? | select(.principal == $p) | .privileges[]?] | index("READ_SECRET") != null')"
echo "cap-eval reads the blind-review HMAC secret: $(databricks grants get secret $KIT_CATALOG.cap_secrets.cap_faithfulness_hmac -o json | jq --arg p "$CAP_EVAL_APP_ID" '[.privilege_assignments[]? | select(.principal == $p) | .privileges[]?] | index("READ_SECRET") != null')"
echo "you approve change sets: $(databricks api get "/api/2.0/account/scim/v2/Groups/$CAP_APPROVERS_ID" -o json | jq --arg n "cap-approvers-$KIT_WORKSPACE_ID-$KIT_ENV" --arg me "$(databricks current-user me -o json | jq -r .id)" '.displayName == $n and ([.members[]? | select(.["$ref"] == "Users/" + $me)] | length == 1)')"
echo "blind reviewers group exists: $(databricks api get "/api/2.0/account/scim/v2/Groups/$CAP_REVIEWERS_ID" -o json | jq --arg n "cap-reviewers-$KIT_WORKSPACE_ID-$KIT_ENV" '.displayName == $n')"
```
The last two match by ID, not name: two installs in one account can each have a `cap-ci`. The rule-set read is a GET; it works with a workspace
profile.

**Do.** If you'll build your own eval task images (step 7), add `cap-image-publisher` to the loop's names; if you'll roll out to
developer machines with MDM (step 8), add `cap-provisioning`.
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
for name in cap-ci cap-probe cap-eval cap-trial; do databricks service-principals create --display-name $name; done
databricks service-principals list --filter 'displayName sw "cap-"' -o json | jq -r '.[] | (.displayName | ascii_upcase | gsub("-"; "_")) as $n | "export \($n)_APP_ID=\(.applicationId) \($n)_ID=\(.id)"' >> ~/cap-values.sh
source ~/cap-values.sh && grep CAP_ ~/cap-values.sh
echo "export KIT_FOLDER=/Workspace/Users/$CAP_CI_APP_ID" >> ~/cap-values.sh && source ~/cap-values.sh && echo $KIT_FOLDER
```
The `grep` prints one line per service principal. The last line sets the kit folder, which holds bundle state, files and experiments: it's
`cap-ci`'s home, which only `cap-ci` and workspace admins can write. Never change it later.

The kit folder isn't under `/Workspace/Shared`: every workspace user can write there, so anyone could change the code the eval Jobs run
as `cap-eval`, and `bundle validate --strict` refuses it ("writable by all workspace users").

Run the `create` loop once; a second run makes a second SP of each name. If the list shows other SPs whose names start with `cap-`, delete
their lines from the file. Then:
- **Add `cap-ci` to the workspace `admins` group** (the UI): Settings > Identity and access > Groups > `admins` > Add members. The picker
  shows display names, and another install in the same account may have a `cap-ci` too: choose the one whose ID is `$CAP_CI_ID`
  (`grep CAP_ ~/cap-values.sh` prints it), then check the admins line of Done when. It manages the other SPs' entitlements and publishes the
  coding-agent config. From then on, Terraform keeps the membership (`databricks_group_member.ci_admin`).
- **Grant `cap-ci` the kit catalog.** The catalog's owner, someone with `MANAGE` on it, or a metastore admin runs:
  ```bash
  databricks grants update catalog $KIT_CATALOG --json "{\"changes\": [{\"principal\": \"$CAP_CI_APP_ID\", \"add\": [\"USE_CATALOG\", \"USE_SCHEMA\", \"CREATE_SCHEMA\", \"MANAGE\"]}]}"
  ```
  Terraform keeps exactly these four afterwards (`databricks_grant.catalog_ci`). Transferring ownership of the catalog to `cap-ci` also
  works, but then you lose the owner's rights.
- **Make `cap-ci` a manager of `cap-eval`** (the UI): Settings > Identity and access > Service principals > `cap-eval` (find it by its
  application ID, `$CAP_EVAL_APP_ID`) > Permissions > grant the role **Service Principal: Manager** to `cap-ci`, picked by its application
  ID as above. You created `cap-eval`, so you hold that role. Terraform takes the rule set over in step 4 and needs to be allowed to; if
  step 4 fails with a permission error on `databricks_access_control_rule_set.eval`, this grant is missing. The Done when line
  "a Manager of cap-eval" checks it without the UI.
- **System tables.** If pre-flight check 8 printed `true` for both schemas, skip this. Otherwise a metastore admin runs this, and again
  with `system.billing`:
  ```bash
  databricks grants update schema system.ai_gateway --json "{\"changes\": [{\"principal\": \"$CAP_CI_APP_ID\", \"add\": [\"USE_SCHEMA\", \"SELECT\"]}]}"
  ```
- **When the kit cannot read a unified trace table**, explicitly enter `unavailable` for the notebook's
  `trace_table` or set `KIT_TRACE_TABLE=unavailable` before creating the values file. Skip the trace table lookup and
  grants in that case. This keeps usage and spending reports, uploaded examples, synthetic tasks and benchmark runs
  available. Transcript sessions and online review of those sessions have no new evidence. Gateway capture and existing
  access grants remain under the administrator's control. A blank field or missing table still fails validation.
- **The unified trace table for session analysis.** Unity Gateway managed tracing
  (`tracing.enabled: true`) is on by default in new installs: prompts, tool inputs/outputs, and replies are stored in Unity Catalog
  (`KIT_TRACE_TABLE`). Claude Code is traced when launched through `ug claude` (a bare `claude` isn't). For Codex, `ug configure`
  also points `~/.codex/config.toml` at a per-user relay service, so every Codex session on the machine is traced: `ug codex`,
  bare `codex`, and the Codex app. The kit's session views, online evals and dashboard pages read this table. If pre-flight check 14 printed `not set up`, an account admin turns on the "Enhanced
  Unity Gateway" preview (account console > Previews), then a metastore admin sets the table up: AI Gateway > Govern > Traces > Set up
  tracing, with a catalog and schema; check 14 then prints its name for `KIT_TRACE_TABLE`. If check 14's `account users` line printed
  `false`, its owner or a metastore admin grants `cap-ci` read on it:
  ```bash
  databricks grants update table $KIT_TRACE_TABLE --json "{\"changes\": [{\"principal\": \"$CAP_CI_APP_ID\", \"add\": [\"SELECT\"]}]}"
  ```
  plus `USE_CATALOG` and `USE_SCHEMA` on its catalog and schema the same way (`grants update catalog`, `grants update schema`). Who else
  reads the table, a row filter and a retention policy are its owner's choice: Databricks keeps it forever unless someone sets one.
- **Mint `cap-ci`'s OAuth secret** for steps 3 to 5. `cap-ci` is a workspace admin, so treat this as an admin credential. It's shown once
  and expires; keep it in your password manager or CI secret store, never in the repository. Pass the lifetime explicitly: the documented
  default is 730 days (63072000s), and a workspace can set its own. `7776000s` is 90 days. With a password manager, this copies the
  secret to the clipboard (on Linux, `xclip -selection clipboard` in place of `pbcopy`); paste it there:
  ```bash
  source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
  databricks service-principal-secrets-proxy create $CAP_CI_ID --lifetime 7776000s -o json | jq -r .secret | pbcopy
  databricks service-principal-secrets-proxy list $CAP_CI_ID -o json | jq -c '.[] | {id, expire_time}'
  ```
  Without a password manager, on macOS, keep it in the Keychain. The block's last line asks for the value twice: paste it (Cmd+V) and
  press Enter each time:
  ```bash
  source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
  databricks service-principal-secrets-proxy create $CAP_CI_ID --lifetime 7776000s -o json | jq -r .secret | pbcopy
  security add-generic-password -U -s cap-ci-$KIT_ENV -a "$CAP_CI_APP_ID" -l "cap-ci OAuth secret ($KIT_ENV)" -w
  ```
  Then clear the clipboard and list the secrets:
  ```bash
  pbcopy < /dev/null
  databricks service-principal-secrets-proxy list $CAP_CI_ID -o json | jq -c '.[] | {id, expire_time}'
  ```
  The `list` runs right after the mint, and on a first install it prints exactly one row. Two rows mean something else minted a secret for
  `cap-ci`: find out what before step 3, because you can't tell from a secret's value which one it is. Write the row's expiry date down; step 4 records it.

  With GitHub Actions, pipe the secret to `gh secret set DATABRICKS_CLIENT_SECRET` instead. When you set up the scheduled probes, do the
  same for `cap-probe` (`$CAP_PROBE_ID`, `CAP_PROBE_CLIENT_SECRET`). Section 9 covers rotation.

  > **How the `cap-ci` secret works.** You mint it here and keep it in your password manager. In step 3 you open a new terminal (the
  > "cap-ci terminal"), run that block, and paste the secret when it asks: the block sets `DATABRICKS_CLIENT_ID` to `cap-ci` and
  > `DATABRICKS_CONFIG_FILE` to `/dev/null`, so the terminal signs in as `cap-ci` and ignores your own profile. Step 4 gives the same secret
  > to Terraform. Why `cap-ci` and not you: it owns the model services and the bundle state, and a service's owner can't be changed later
  > (gap 46), so deploys have to run as it. You only need the secret again to deploy, or to rotate it (section 9).
- **Store `cap-trial`'s OAuth secret in Unity Catalog.** The eval Jobs run as `cap-eval` and create every trial's Sandbox as `cap-trial`,
  so `cap-eval` reads this secret at run time. It never goes into a Sandbox. You create the schema that holds it and own it, so `cap-ci`
  gets no rights on it, and you make the two grants by hand: `cap-ci` can't grant on a secret it doesn't own. The secret goes straight
  from the mint into Unity Catalog through a pipe, so it's never on screen or on a command line. Don't add `--debug`: debug logging
  prints request and response bodies, and the first line turns it off:
  ```bash
  source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE && unset DATABRICKS_LOG_LEVEL DATABRICKS_LOG_FILE
  databricks schemas create cap_secrets $KIT_CATALOG --comment "Kit service principal secrets. The admin owns it; cap-ci has no rights here."
  databricks service-principal-secrets-proxy create $CAP_TRIAL_ID --lifetime 7776000s -o json \
    | jq --arg c "$KIT_CATALOG" '{name: "cap_trial_oauth", catalog_name: $c, schema_name: "cap_secrets", value: .secret, comment: "cap-trial OAuth secret, read by cap-eval"}' \
    | databricks secrets-uc create-secret --json @/dev/stdin -o json | jq '{full_name}'
  databricks grants update schema $KIT_CATALOG.cap_secrets --json "{\"changes\": [{\"principal\": \"$CAP_EVAL_APP_ID\", \"add\": [\"USE_SCHEMA\"]}]}"
  databricks grants update secret $KIT_CATALOG.cap_secrets.cap_trial_oauth --json "{\"changes\": [{\"principal\": \"$CAP_EVAL_APP_ID\", \"add\": [\"READ_SECRET\"]}]}"
  python3 -c 'import secrets; print(secrets.token_hex(32))' \
    | jq -R --arg c "$KIT_CATALOG" '{name: "cap_faithfulness_hmac", catalog_name: $c, schema_name: "cap_secrets", value: ., comment: "Blind-review HMAC key, read by cap-eval only"}' \
    | databricks secrets-uc create-secret --json @/dev/stdin -o json | jq '{full_name}'
  databricks grants update secret $KIT_CATALOG.cap_secrets.cap_faithfulness_hmac --json "{\"changes\": [{\"principal\": \"$CAP_EVAL_APP_ID\", \"add\": [\"READ_SECRET\"]}]}"
  databricks service-principal-secrets-proxy list $CAP_TRIAL_ID -o json | jq -c '.[] | {id, expire_time}'
  ```
  The `list` prints one row; write its expiry date down with `cap-ci`'s. If `create-secret` failed, the `list` still shows the SP secret
  the first line minted: delete it (`databricks service-principal-secrets-proxy delete $CAP_TRIAL_ID <secret id>`) before trying again.
  `USE_SCHEMA` also lets `cap-eval` see the other secrets' names and metadata in the schema, but not their values. The grants are
  permanent: every eval run reads this secret.

- **Create the approvers group.** Its direct members approve this environment's change sets, and step 4 grants it the approvals table
  (`cap_obs.change_approvals_v1`), so it must exist first. Unity Catalog grants nothing to a workspace-local group, so it's an account
  group, created through the workspace (a workspace admin may, and gets Manage on it), and named with the workspace ID, since account
  group names are account-wide. It isn't added to the workspace, so it gives no workspace access:
  ```bash
  source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
  G=$(databricks api post /api/2.0/account/scim/v2/Groups --json "{\"schemas\": [\"urn:ietf:params:scim:schemas:core:2.0:Group\"], \"displayName\": \"cap-approvers-$KIT_WORKSPACE_ID-$KIT_ENV\"}" -o json | jq -r .id)
  ME=$(databricks current-user me -o json | jq -r .id)
  [ -n "$G" ] && [ "$G" != null ] && databricks api patch "/api/2.0/account/scim/v2/Groups/$G" --json "{\"schemas\": [\"urn:ietf:params:scim:api:messages:2.0:PatchOp\"], \"Operations\": [{\"op\": \"add\", \"value\": {\"members\": [{\"value\": \"$ME\"}]}}]}" \
    && echo "export CAP_APPROVERS_ID=$G" >> ~/cap-values.sh && source ~/cap-values.sh && echo $CAP_APPROVERS_ID
  ```
  The last line prints the group's ID, or nothing when the create failed:
  - **A permission error** means your account doesn't let workspace admins create account groups. An account admin creates
    `cap-approvers-<workspace ID>-<env>` in the account console (User management > Groups), adds you, and gives you Manage on it; then
    put its ID in `~/cap-values.sh` as `CAP_APPROVERS_ID`.
  - **"already exists"** means it was made before. If it's this install's (a re-run, or the account admin's), find its ID with
    `databricks api get "/api/2.0/account/scim/v2/Groups?filter=displayName%20eq%20%22cap-approvers-$KIT_WORKSPACE_ID-$KIT_ENV%22&attributes=id,displayName"`,
    put it in `~/cap-values.sh` as `CAP_APPROVERS_ID`, and check the Done when line. If not, have it renamed. Approval is single-person for now (gap 83): whoever drafts a change can
  approve it. Its creator, holders of Manage on it and account admins change who's in it.

- **Create the blind-reviewers group (empty).** Its direct members answer blind human faithfulness reviews in `cap-admin` (`/review`).
  Leave it empty at install — do **not** add yourself if you are a workspace admin, an `eval_reader`, or the owner of `cap_secrets`.
  For strict blinding, add only non-admin human reviewers who are **not** workspace admins, **not** in `eval_readers` (an `eval_reader`
  can still search `harbor_trials` by diff text), and **not** the owner of `cap_secrets`, and give them `CAN_USE` on `cap-admin` and the
  `cap-evals` SQL warehouse via a workspace-assigned group in `kit.yaml`'s `command_center_group` (two memberships: the unassigned account
  group `cap-reviewers-<workspace_id>-<env>` cannot be named in `command_center_group`). Reviewers without `eval_readers` access see
  `/review` and Home; analytics result pages require `eval_readers` access (intended blindness):
  ```bash
  source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
  R=$(databricks api post /api/2.0/account/scim/v2/Groups --json "{\"schemas\": [\"urn:ietf:params:scim:schemas:core:2.0:Group\"], \"displayName\": \"cap-reviewers-$KIT_WORKSPACE_ID-$KIT_ENV\"}" -o json | jq -r .id)
  [ -n "$R" ] && [ "$R" != null ] && echo "export CAP_REVIEWERS_ID=$R" >> ~/cap-values.sh && source ~/cap-values.sh && echo $CAP_REVIEWERS_ID
  ```

**Check:** every line of Done when prints `true` (the Manager line can't be `true` until its UI step is done). A `false` names the missing
step; the usual ones are the admins membership of the wrong `cap-ci` (compare IDs, not names) and a Manager grant made to the other one.

## 2. Put your values in the repository
**Runs as:** you, in a branch of your clone and the terminal from step 0. No workspace calls.

**Changes, costs, undo:** adds the environment's folder `config/$KIT_ENV/` (your values in `config/$KIT_ENV/kit.yaml`) in your clone;
nothing in the workspace, nothing costs anything. Undo: `git switch main`, delete the branch,
and remove the new files (`git clean -n` lists them first).

**Done when** (read-only, in the clone):
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
echo "kit.yaml for $KIT_ENV names your catalog: $(test "$(yq -r .catalog config/$KIT_ENV/kit.yaml 2>/dev/null)" = "$KIT_CATALOG" && echo true || echo false)"
echo "kit.yaml for $KIT_ENV names your kit folder: $(test "$(yq -r .kit_folder config/$KIT_ENV/kit.yaml 2>/dev/null)" = "$KIT_FOLDER" && echo true || echo false)"
echo "kit.yaml for $KIT_ENV gives every bundle its values: $(test "$(echo 'jsonencode(local.problems)' | terraform -chdir=infra/terraform/workspace/modules/bundle-vars console -var "environment=$KIT_ENV" -var "repo=$PWD")" = '"[]"' && echo true || echo false)"
```

**Do.** Run each block once; to redo one, first delete what it made (the `$KIT_ENV` file or folders).

The coding-agent config and the client versions: copy the kit's `config/dev` folder and swap in your catalog and host. The developers'
managed files (the Claude Code routing, MCP allowlist and tracing drop-ins, the Codex managed config and model catalog) aren't copied:
Terraform renders them from this folder (`infra/terraform/workspace/modules/client-files`).

```bash
cp -R config/dev config/$KIT_ENV
find config/$KIT_ENV -type f -exec perl -pi -e "s#cap_dev_catalog#$KIT_CATALOG#g; s#https://example-dev.cloud.databricks.com#$KIT_HOST#g" {} +
```

The copy brought the kit workspace's `kit.yaml` along: replace it with your values. Terraform reads this file in step 4
(`infra/terraform/workspace/kit.tf`), and the comments in `config/dev/kit.yaml` say what each key is for. Keep every value in quotes:
YAML reads an unquoted `yes`, `0x1f` or `1e5` as a boolean or a number, and Terraform's plan refuses one. Values can't hold
invisible characters (zero-width spaces, direction controls) or private-use characters; the check names the character's code point and
its line. Ordinary spaces and visible letters in any language are fine.

```bash
cat > config/$KIT_ENV/kit.yaml <<EOF
catalog: "$KIT_CATALOG"
workspace_host: "$KIT_HOST"
workspace_id: "$KIT_WORKSPACE_ID"
account_id: "$KIT_ACCOUNT_ID"
warehouse_id: "$KIT_WAREHOUSE_ID"
kit_folder: "$KIT_FOLDER"
ci_client_id: "$CAP_CI_APP_ID"
probe_client_id: "$CAP_PROBE_APP_ID"
eval_client_id: "$CAP_EVAL_APP_ID"
trial_client_id: "$CAP_TRIAL_APP_ID"
bundles:
  admin:
    admin_user: "$KIT_ADMIN_EMAIL"
  telemetry:
    alert_email: "$KIT_ADMIN_EMAIL"
  evals:
    alert_email: "$KIT_ADMIN_EMAIL"
    integrity_reviewers: "$KIT_ADMIN_EMAIL"
    session_reviewers: "$KIT_ADMIN_EMAIL"
terraform:
  eval_job_deployers: []
  obs_readers: ["$KIT_ADMIN_EMAIL"]
  eval_readers: ["$KIT_ADMIN_EMAIL"]
  model_service_users: ["$KIT_DEVELOPERS"]
  trace_table: "$KIT_TRACE_TABLE"
  secret_recorders: ["$KIT_ADMIN_EMAIL"]
  admin_app_name: "cap-admin"
EOF
```

`admin_app_name` gives the command center's service principal its read-only grants in step 4. To skip the app, leave that line out
and skip its deploy in step 3 (keep `bundles.admin`: the values check reads every bundle). If you created `cap-image-publisher`, also run
`echo "image_publisher_client_id: \"$CAP_IMAGE_PUBLISHER_APP_ID\"" >> config/$KIT_ENV/kit.yaml`, and for
`cap-provisioning`, `echo "provisioning_client_id: \"$CAP_PROVISIONING_APP_ID\"" >> config/$KIT_ENV/kit.yaml` (both are top-level
keys). If you add eval reviewers later, add each one to `terraform.eval_readers` and to `bundles.evals.integrity_reviewers` or
`bundles.evals.session_reviewers`, comma-separated (the online review: they read developers' prompts and replies there).

The model pickers show each org service by its name ("coding_default" as "Coding default"). To give one a label instead, add a
top-level `model_labels` mapping, as `config/dev/kit.yaml` does: `coding_default: "Coding default (Claude Sonnet 5.5)"`. Codex's model
catalog has an entry for GPT-6.2 Sol, the backing model of the kit's `coding_codex`; a Codex service on another model needs its entry
added first (`docs/gaps.md`, gap 39), or Terraform's plan in step 4 stops and names it.

The `dev` config also lists the kit workspace's own extra services (`bundles/core/resources/model_services_dev.yml`), which your target
doesn't create. Keep only the kit's three (target `kit` creates those); a default that names another model goes back to the kit's (`coding_fast` for Haiku,
`coding_default` otherwise), so Claude Code's model aliases keep pointing at a service it may use. Add your own services later as in
`docs/admin-playbook.md` section 6 ("Model"):

```bash
c=config/$KIT_ENV/coding-agent-config.json
kit='[.]cap_gateway[.]coding_(default|fast|codex)$'
jq --arg k "$kit" '.enabled_agents[].config |= ((if .models.model_services then .models.model_services |= map(select(test($k))) else . end)
  | (if .default_models then .default_models |= with_entries(if (.value | test($k)) then . else .value = (.value | sub("[^.]+$"; ""))
      + (if .key == "default_haiku_model" then "coding_fast" else "coding_default" end) end) else . end))' $c > $c.tmp && mv $c.tmp $c
grep -rhoE '(cap_gateway|system[.]ai)[.][a-z0-9_-]+' config/$KIT_ENV | sort -u
```
The last line prints the three `cap_gateway.coding_*` names and `system.ai.genie_one_mcp`.

The copy also brought the kit workspace's kill switch. Write yours with an empty list, so no service starts out cut off in your
environment:

```bash
printf '{\n  "killed_model_services": []\n}\n' > config/$KIT_ENV/kill-switch.json
```

`config/$KIT_ENV/client.json` came with the copy: the versions of `ug`,
Claude Code, Codex and the Databricks CLI for your developers' machines (step 8). Keep the kit's for a first install: the eval Jobs install
the same Claude Code and Codex versions (`bundles/evals`' defaults, or `bundles.evals.claude_code_version` and `codex_version` in your
`kit.yaml`), and config-check fails a pull request where they differ (`docs/admin-playbook.md`
section 6 has how to change one).

The bundles need no target of your own. Each `databricks.yml` has two: `dev`, marked default, for the kit's own workspace, and `kit`
for every other environment. `kit` takes the workspace from the identity that deploys it and every value from your `kit.yaml`:
`infra/terraform/workspace/modules/bundle-vars` maps its keys to each bundle's variables, and the `bundles:` section above holds the
values only one bundle reads. The command center and the evals find the `cap-evals` warehouse, which `bundles/core` creates in step 3,
by name. So **every bundle command below passes `-t kit`**, never the default. A bundle variable with a default can be set under
`bundles:` too: `canary_pause_status: "UNPAUSED"` under `evals` turns on the daily canary, and its cost. The `kit` target creates the
kit's three model services only; one of your own needs a target named after your environment (config-check names a service the
config lists that `bundles/core` doesn't create). Commit the branch: it's your installation's configuration.

**CI** is your git provider's, so adapting it is up to you; for a first install, skip it and run steps 3 to 5 from your machine. The
workflows under `.github/workflows/` carry the kit's own workspace values in their `env:` blocks. To adapt them:
- replace the host, `cap-ci`'s and `cap-probe`'s client IDs, and the catalog in the probe model names (`MCP_PROBE_MODEL`, `ACCEPT_MODEL`);
- set the Terraform state connection (`PG_CONN_STR`, available after step 3) and `TF_VAR_environment` (the kit's is `dev`) in
  `terraform-workspace.yml`;
- replace the registry, the image schema and `PUBLISHER_CLIENT_ID` in `sandbox-images.yml`;
- set `KIT_ENVIRONMENT` in `bundles.yml`'s `env:` to your environment before its first run: its Bundle values step gives every bundle
  command your values and the target (`kit`). Left at `dev`, the workflow plans and deploys the kit's own workspace's values. Without the command center, take `admin` out of its `BUNDLES` and remove that step and
  its record step;
- in `policy-accept.yml` and `probes.yml`, set the render step's `environments: dev` to your environment, and the client image's
  (`clients/Dockerfile`) `clients/rendered/policies/*/dev/` paths to it: they test with dev's rendered client files;
- the workflows run on `runs-on: [self-hosted, cap-dev]`: register a runner with those labels, or change them. With an IP access list,
  hosted runners can't reach the workspace, so the runner has to be inside your network, and it needs port 5432 to the Lakebase endpoint;
- `probes.yml` runs on a schedule as soon as it's on the default branch: disable it until its runner and `CAP_PROBE_CLIENT_SECRET` exist.

**Check:** the kit workspace's own names and IDs must not be left in your copies. The markers are the dev host, the dev catalog and every ID
in `config/dev/kit.yaml` (its own file, so the list stays current). The output lists the files that still have one, then
`dev leftovers: none`:
```bash
DEV=$(perl -ne 'print "$1|" if /^\s*(?:catalog|workspace_host):\s*"(?:https:\/\/)?([^"\/]+)/; print "$1|" while /"([0-9a-f]{8}-[0-9a-f-]{27}|[0-9]{10,}|[0-9a-f]{16})"/g' config/dev/kit.yaml)
DEV=${DEV%|}
if grep -rlE "$DEV" config/$KIT_ENV; then echo "dev leftovers: listed above"; else echo "dev leftovers: none"; fi
```
Then the **Done when** block above should print `true` on every line.

## 3. Deploy `bundles/core` and `bundles/admin` as `cap-ci`
Deploy core as `cap-ci` so that `cap-ci` owns the model services: a model service's owner can't be changed later (gap 46), and the
service runs with its owner's rights. Then the command center app (`bundles/admin`): it has to exist before step 4, which looks up its
service principal by the app's name.

**Open a new terminal: the cap-ci terminal** for steps 3 to 5, so your own credentials stay out of it. Set it up with one of these
blocks; its last line prints `cap-ci`. If you keep the secret in a password manager, paste this block; its last line waits for you to
paste the secret and press Enter, and shows nothing:

```bash
source ~/cap-values.sh && cd "$KIT_REPO"
unset DATABRICKS_CONFIG_PROFILE
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=$KIT_HOST DATABRICKS_CLIENT_ID=$CAP_CI_APP_ID
read -rs DATABRICKS_CLIENT_SECRET
```

Then:

```bash
export DATABRICKS_CLIENT_SECRET
mkdir -p .kit-admin && export KIT_OUT=$PWD/.kit-admin
databricks current-user me -o json | jq -r .displayName
```

If you keep it in the macOS Keychain (step 1):

```bash
source ~/cap-values.sh && cd "$KIT_REPO"
unset DATABRICKS_CONFIG_PROFILE
export DATABRICKS_CONFIG_FILE=/dev/null DATABRICKS_HOST=$KIT_HOST DATABRICKS_CLIENT_ID=$CAP_CI_APP_ID
export DATABRICKS_CLIENT_SECRET="$(security find-generic-password -s cap-ci-$KIT_ENV -a "$CAP_CI_APP_ID" -w)"
mkdir -p .kit-admin && export KIT_OUT=$PWD/.kit-admin
databricks current-user me -o json | jq -r .displayName
```

Either way, then write your bundle values for the commands below (Terraform, `jq` and `yq`; no changes in the workspace). It first
clears any `BUNDLE_VAR_*` the terminal already has and the values files of an earlier run, then writes new ones only if `kit.yaml`
gives every bundle its values and this terminal is signed in to `kit.yaml`'s workspace (target `kit` deploys wherever the terminal
is). The last line says `bundle values written`; otherwise it prints what to fix (in `config/$KIT_ENV/kit.yaml`, or the terminal's
sign-in), and the bundle commands below stop at the missing file. Fix it and run the block again.

```bash
for v in $(env | sed -n 's/^\(BUNDLE_VAR_[^=]*\)=.*/\1/p'); do unset $v; done
m=infra/terraform/workspace/modules/bundle-vars && mkdir -p "$KIT_OUT/bundle-vars" && find "$KIT_OUT/bundle-vars" -name '*.env' -delete
p=$(echo 'jsonencode(local.problems)' | terraform -chdir=$m console -var "environment=$KIT_ENV" -var "repo=$PWD")
have=$(databricks auth describe -o json | jq -r .details.host) && want=$(yq -r .workspace_host config/$KIT_ENV/kit.yaml)
if [ "$p" = '"[]"' ] && [ "${have%/}" = "${want%/}" ]; then
  v=$(echo 'jsonencode(local.vars)' | terraform -chdir=$m console -var "environment=$KIT_ENV" -var "repo=$PWD")
  for b in core admin telemetry evals; do echo "$v" | jq -r --arg b $b 'fromjson | .[$b] | to_entries[] | "export BUNDLE_VAR_\(.key)=\(.value | @sh)"' > "$KIT_OUT/bundle-vars/$b.env"; done
  echo "bundle values written: $KIT_ENV in $want"
else
  echo "not written. kit.yaml's problems: $p. This terminal is signed in to $have; kit.yaml's workspace is $want."
fi
```

Each deploy below comes after its own plan: validate and plan, read the plan, then deploy. Output goes to `.kit-admin/` in the clone
(add `.kit-admin/` to `.git/info/exclude` so it stays out of commits). Validate and plan `bundles/core`:

```bash
(cd bundles/core && . "$KIT_OUT/bundle-vars/core.env" && databricks bundle validate --strict -t kit) > "$KIT_OUT/step3-output.txt" 2>&1; echo "validate exit: $?"
(cd bundles/core && . "$KIT_OUT/bundle-vars/core.env" && databricks bundle plan -t kit) > "$KIT_OUT/plan-core-$KIT_ENV.txt" 2>&1; echo "plan exit: $?"
```

**Stop here** and read `.kit-admin/plan-core-<env>.txt`: a first install only creates. Stop on any delete or recreate (playbook
section 2). Then deploy core
and check that `cap-ci` owns the services (your own profile can't read them until step 4's grants):

```bash
(cd bundles/core && . "$KIT_OUT/bundle-vars/core.env" && databricks bundle deploy -t kit) >> "$KIT_OUT/step3-output.txt" 2>&1; echo "deploy exit: $?"
for s in coding_default coding_fast coding_codex cap_assistant; do echo "$s is owned by cap-ci: $(databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.$s -o json | jq --arg a "$CAP_CI_APP_ID" '.effective_owner == $a')"; done
```

Then the command center: validate and plan, read the plan, deploy and start it:

```bash
(cd bundles/admin && . "$KIT_OUT/bundle-vars/admin.env" && databricks bundle validate --strict -t kit) >> "$KIT_OUT/step3-output.txt" 2>&1; echo "validate exit: $?"
(cd bundles/admin && . "$KIT_OUT/bundle-vars/admin.env" && databricks bundle plan -t kit) > "$KIT_OUT/plan-admin-$KIT_ENV.txt" 2>&1; echo "plan exit: $?"
```

**Stop here** and read `.kit-admin/plan-admin-<env>.txt` (a first install only creates), then deploy and start the app:

```bash
(cd bundles/admin && . "$KIT_OUT/bundle-vars/admin.env" && databricks bundle deploy -t kit && databricks bundle run cap_admin -t kit) >> "$KIT_OUT/step3-output.txt" 2>&1; echo "deploy and run exit: $?"
```

The app's `bundle run` deploys its code. A later `bundle deploy` ships new code only when the app's own settings change, so run
`bundle run cap_admin` after every deploy of `bundles/admin` (CI does). The Databricks Apps platform installs and builds the app; the run
ends with its URL. Never deploy a bundle from a person's profile. Bundle state is per deployer, so a later deploy as `cap-ci` would try to create everything
again.

**Done when** (read with your profile in your own terminal, after the deploys):
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
echo "cap_* schemas (eight): $(databricks schemas list $KIT_CATALOG -o json | jq '[.[]?.name | select(startswith("cap_"))] | length')"
echo "cap-evals warehouse: $(databricks warehouses list -o json | jq 'any(.[]?; .name == "cap-evals")')"
echo "cap-tfstate project: $(databricks postgres get-project projects/cap-tfstate -o json >/dev/null 2>&1 && echo true || echo false)"
echo "command center state: $(databricks apps get cap-admin -o json | jq -r '.app_status.state')"
```

**Check:** each of the four owner lines in the cap-ci terminal printed `true`: a service's owner can't be changed later (gap 46). The
command center prints `RUNNING`, and its URL is
`databricks apps get cap-admin -o json | jq -r .url`.

## 4. Apply `infra/terraform/workspace` as `cap-ci`
Terraform grants the access in the table above (the command center's service principal included, found by `admin_app_name`), sets the
SPs' entitlements, publishes the coding-agent config, and creates the usage and session views, the eval tables, the command center's
two feed tables and the volume `cap_gateway.clients` with what developer machines install. Creating the session views fails if `cap-ci` can't read `KIT_TRACE_TABLE` (step 1).

**If pre-flight check 6 found a published config,** import it, so the apply overwrites it with the kit's instead of trying to create a
second one (the API has no delete). The import and the plan that follows were checked; the overwrite itself hasn't been applied yet. Save it first, from your own terminal:
`databricks api get /api/ai-gateway/v2/coding-agent-configs -o json > ~/coding-agent-config-before.json`, and run the import block below
the first one.

The state lives in the `cap-tfstate` project from step 3, in schema `cap_workspace_dev` whatever `KIT_ENV` is (`versions.tf`).
`cap-ci` created the project, so it can already sign in. In the `cap-ci` terminal:

```bash
EP=projects/cap-tfstate/branches/production/endpoints/primary
PG_HOST=$(databricks postgres get-endpoint $EP -o json | jq -r .status.hosts.host)
export PGPASSWORD=$(databricks postgres generate-database-credential $EP -o json | jq -r .token)
export PG_CONN_STR="postgres://$CAP_CI_APP_ID@$PG_HOST:5432/databricks_postgres?sslmode=verify-full"
export TF_VAR_ci_client_secret="$DATABRICKS_CLIENT_SECRET"
export TF_VAR_environment=$KIT_ENV
terraform -chdir=infra/terraform/workspace init -no-color > "$KIT_OUT/step4-init.txt" 2>&1; echo "init exit: $?"
```

Only if a config was already published (above), import it:

```bash
CONFIG_ID=$(jq -r '.coding_agent_configs[0].name | split("/") | last' ~/coding-agent-config-before.json)
terraform -chdir=infra/terraform/workspace import -no-color restful_resource.coding_agent_config "{\"id\": \"/api/ai-gateway/v2/coding-agent-configs/$CONFIG_ID\", \"path\": \"/api/ai-gateway/v2/coding-agent-configs\"}"; echo "import exit: $?"
```

Plan, outside the repository. `TF_VAR_environment` selects `config/$KIT_ENV/kit.yaml`, and a saved plan holds that value.
`ci_client_secret` is ephemeral, so Terraform never writes it to the plan or to state, and the apply below reads it again from
`TF_VAR_ci_client_secret`. Run the plan and the apply in this same shell:

```bash
terraform -chdir=infra/terraform/workspace plan -no-color -out=$HOME/cap-tfplan > $HOME/cap-tfplan-output.txt 2>&1; echo "plan exit: $?"
terraform -chdir=infra/terraform/workspace show -no-color $HOME/cap-tfplan > $HOME/cap-tfplan.txt; echo "show exit: $?"
grep -E 'Plan:|No changes' $HOME/cap-tfplan-output.txt
```

Read `~/cap-tfplan.txt` before you apply it: a first install only creates. Then apply, and plan again; the second plan must exit 0
("No changes"):

```bash
terraform -chdir=infra/terraform/workspace apply -no-color $HOME/cap-tfplan > $HOME/cap-tfapply-output.txt 2>&1; echo "apply exit: $?"
terraform -chdir=infra/terraform/workspace plan -no-color -detailed-exitcode > $HOME/cap-tfplan2-output.txt 2>&1; echo "second plan exit: $?"
```

Then give your developers and readers `USE CATALOG` on the kit catalog where they lack it, in the same terminal. Terraform doesn't grant
it: a Terraform grant on your catalog would replace whatever else each of them holds there. This block only adds, and never removes:

```bash
terraform -chdir=infra/terraform/workspace output -json catalog_users | jq -r '.[]' | while IFS= read -r p; do
  has=$(databricks grants get-effective catalog $KIT_CATALOG --principal "$p" -o json </dev/null | jq '[.privilege_assignments[]?.privileges[]?.privilege] | index("USE_CATALOG") != null or index("ALL_PRIVILEGES") != null')
  if [ "$has" = true ]; then echo "$p: has USE CATALOG"; else databricks grants update catalog $KIT_CATALOG --json "{\"changes\": [{\"principal\": \"$p\", \"add\": [\"USE_CATALOG\"]}]}" </dev/null >/dev/null && echo "$p: granted USE CATALOG"; fi
done
```

The `PGPASSWORD` token lasts an hour; if more has passed, run its line from the first block again. If the apply fails creating a table,
plan and apply once more before you look further: in one clean-room install the same tables were created on the second apply. You'll need
`infra/terraform/workspace/state-owner.sql` only if people other than `cap-ci` will run Terraform (README, "State"). Once CI is set up,
Terraform changes go through it: `terraform-workspace.yml` applies only the plan a pull request approved.

Then, in your own terminal, record the expiry of the secrets you minted in step 1 for the admin command center (section 9): only an
SP's manager can list its secrets, so `cap-ci` and CI can't.

**Done when** (read with your profile, in your own terminal):
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
keys='{default_agent, enabled_agents, mcp_servers, skills, smart_defaults} | with_entries(select(.value != null))'
pub=$(databricks api get /api/ai-gateway/v2/coding-agent-configs -o json | jq -S ".coding_agent_configs[0] | $keys")
repo=$(jq -S "$keys" config/$KIT_ENV/coding-agent-config.json)
echo "published config equals config/$KIT_ENV/coding-agent-config.json (run from the repository root): $([ -n "$pub" ] && [ "$pub" = "$repo" ] && echo true || echo false)"
echo "usage table: $(databricks tables get $KIT_CATALOG.cap_obs.gateway_requests -o json >/dev/null 2>&1 && echo true || echo false)"
echo "agent sessions view: $(databricks tables get $KIT_CATALOG.cap_obs.agent_sessions -o json >/dev/null 2>&1 && echo true || echo false)"
echo "developer volume (if you're in KIT_DEVELOPERS): $(databricks fs ls dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/config/$KIT_ENV -o json >/dev/null 2>&1 && echo true || echo false)"
```

**Check:** the second plan exits 0 (in the cap-ci terminal, above). The first line prints `true` once the config is published. The
developer-volume line matters only if you're in `KIT_DEVELOPERS`: that's who can read the volume developers' machines install from (step 8).

**The approvals table is create-only.** Terraform never changes `cap_obs.change_approvals_v1` after it creates it. An update would
alter it, and cap-deploy would then refuse every approval for good. Two rules follow:
- **If a plan shows any action on `databricks_sql_table.change_approvals` other than a create, don't apply it.** The kit's CI fails
  such a plan.
- **If Terraform state is lost, import the table before any apply,** as with the eval tables and `cap_obs.app_actions_v1` (`infra/terraform/workspace/README.md`):
  `terraform import databricks_sql_table.change_approvals $KIT_CATALOG.cap_obs.change_approvals_v1` and `terraform import databricks_sql_table.app_actions $KIT_CATALOG.cap_obs.app_actions_v1`. A lost-state plan shows a create,
  which empties the table with `CREATE OR REPLACE`. The table keeps its ID, so the pin still matches, but its history then shows that
  commit after version 0, and cap-deploy refuses every approval. That fails closed, and the approvals in it are gone. Re-pinning can't
  clear it: the recovery is dropping the table and letting Terraform create it again (a new ID and history), then the bootstrap
  notebook's `repin`, whose word names the environment, the old pin and the new.

**The trust root:** anyone with direct access to the catalog's storage (a metastore or storage-credential admin) could forge an
approval, and cap-deploy refuses to apply while anyone holds `EXTERNAL_USE_SCHEMA` on `cap_obs`.

## 5. Deploy `bundles/telemetry` and `bundles/evals` as `cap-ci`
Telemetry reads the usage views from step 4. Skip the second command if you don't want the eval Jobs, or if pre-flight check 10 found no
Sandboxes. The evals deploy first builds one wheel with `python3` (3.9 or later; standard library only) from `evals/harbor` and the files
the eval Jobs read (the Claude Code policy tiers, `config/`, the model services files, `skills/`), and uploads it to the volume
`cap_evals.evals_code`. Every eval task installs it and runs from that copy, never from the bundle's `/Workspace` folder: on a new
workspace, serverless reads of `/Workspace` files can fail for hours (`docs/evidence/m15-evals-from-volume.md`). In the same terminal:

```bash
(cd bundles/telemetry && . "$KIT_OUT/bundle-vars/telemetry.env" && databricks bundle validate --strict -t kit) > "$KIT_OUT/step5-output.txt" 2>&1; echo "telemetry validate exit: $?"
(cd bundles/telemetry && . "$KIT_OUT/bundle-vars/telemetry.env" && databricks bundle plan -t kit) > "$KIT_OUT/plan-telemetry-$KIT_ENV.txt" 2>&1; echo "telemetry plan exit: $?"
(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle validate --strict -t kit) >> "$KIT_OUT/step5-output.txt" 2>&1; echo "evals validate exit: $?"
(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle plan -t kit) > "$KIT_OUT/plan-evals-$KIT_ENV.txt" 2>&1; echo "evals plan exit: $?"
```

**Stop here** and read both plans (a first install only creates). Then deploy each:

```bash
(cd bundles/telemetry && . "$KIT_OUT/bundle-vars/telemetry.env" && databricks bundle deploy -t kit) >> "$KIT_OUT/step5-output.txt" 2>&1; echo "telemetry deploy exit: $?"
```

```bash
(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle deploy -t kit) >> "$KIT_OUT/step5-output.txt" 2>&1; echo "evals deploy exit: $?"
```

**Done when** (read with your profile, in your own terminal):
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
echo "[cap] alerts: $(databricks alerts-v2 list-alerts -o json | jq '[.[] | select(.display_name | startswith("[cap]"))] | length') (5 without evals, 10 with)"
echo "[cap] alerts paused: $(databricks alerts-v2 list-alerts -o json | jq '[.[] | select(.display_name | startswith("[cap]")) | select(.schedule.pause_status == "PAUSED")] | length') (5 usage alerts, plus the canary-missing alert with evals)"
echo "dashboards: $(databricks lakeview list -o json | jq '[.[] | select(.display_name | startswith("Coding-agent"))] | length') (2 with evals, 1 without)"
JOB=$(databricks jobs list --name cap-harbor-regression -o json | jq -r '.[0].job_id'); echo "cap-harbor-regression runs as cap-eval: $(databricks jobs get $JOB -o json | jq --arg a "$CAP_EVAL_APP_ID" '.run_as_user_name == $a')"
echo "the eval Jobs' wheel is on the volume: $(databricks fs ls dbfs:/Volumes/$KIT_CATALOG/cap_evals/evals_code/.internal 2>/dev/null | grep -c '^cap_kit_evals-') (1 or more)"
```

**Check:** the counts above are the ones this step expects. A `false` on the Job line means the Job runs as someone else: stop, because
the eval Jobs' rights are `cap-eval`'s (the line asks `jobs get`, because `jobs list` shows `run_as` as null). The usage alerts stay paused until step 6 says to turn them on.

## 6. Check it works
**Runs as:** your profile in your own terminal (the gateway ping, the reads, the command center's URL); the `cap-ci` terminal for the oracle run.

**Changes, costs, undo:** the ping is one request, a fraction of a cent, and one usage row. The oracle runs trials in Sandboxes and appends
eval rows to `cap_evals`; it spends no model tokens. The reads run on `cap-evals` (auto-stop after 5 minutes), not on `KIT_WAREHOUSE_ID`.
Nothing to undo: the rows stay in their tables.

**Done when** (read-only; run each line once, after its wait, because a repeated query keeps the warehouse up):
```bash
source ~/cap-values.sh && cd "$KIT_REPO" && export DATABRICKS_CONFIG_PROFILE=$KIT_PROFILE
EVAL_WH=$(databricks warehouses list -o json | jq -r '.[] | select(.name == "cap-evals") | .id')
GW="SELECT service_name, sum(requests) AS requests, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens FROM $KIT_CATALOG.cap_obs.gateway_daily WHERE event_date >= current_date() - INTERVAL 1 DAY GROUP BY ALL"
OR="SELECT suite, run_id, count(*) AS trials, count_if(reward = 1) AS reward_1, count_if(reward IS NULL) AS no_reward, max(started_at) AS started FROM $KIT_CATALOG.cap_evals.harbor_trials WHERE harness = 'oracle' GROUP BY suite, run_id QUALIFY row_number() OVER (PARTITION BY suite ORDER BY started DESC) = 1"
GWBODY=$(jq -n --arg w "$EVAL_WH" --arg s "$GW" '{warehouse_id: $w, wait_timeout: "30s", statement: $s}')
ORBODY=$(jq -n --arg w "$EVAL_WH" --arg s "$OR" '{warehouse_id: $w, wait_timeout: "30s", statement: $s}')
echo "gateway ping in gateway_daily (last day): $(databricks api post /api/2.0/sql/statements -o json --json "$GWBODY" | jq -c '.result.data_array')"
echo "latest oracle run per suite (suite, run, trials, reward 1, no reward, started): $(databricks api post /api/2.0/sql/statements -o json --json "$ORBODY" | jq -c 'if .status.state == "SUCCEEDED" then (.result.data_array // "no oracle run in harbor_trials yet") else .status.error.message end')"
```

**Do.**
- **Gateway:** in your own terminal from step 0, if `KIT_DEVELOPERS` includes you:
  ```bash
  databricks api post /ai-gateway/anthropic/v1/messages --json "{\"model\": \"$KIT_CATALOG.cap_gateway.coding_fast\", \"max_tokens\": 16, \"messages\": [{\"role\": \"user\", \"content\": \"ping\"}]}"
  ```
  It answers with a short message. Check once, about 25 minutes after the call, when the row reaches `cap_obs.gateway_daily` (the
  Done when line above) and the dashboard "Coding-agent gateway (T0)" (on the Dashboards page). Don't poll for it.
- **Evals,** if you deployed them: in the `cap-ci` terminal, run the oracle, which applies each task's reference solution. It checks
  Sandboxes, verifiers and the eval tables without spending model tokens:
  ```bash
  (cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle run cap_harbor_regression -t kit --params suite=suites/smoke.yaml,agent=oracle,attempts=1)
  ```
  The smoke suite is one small task written for the kit (`cap/fix-median`); its trial replays the task's Dockerfile, so Sandboxes need
  outbound access to the Ubuntu package archive, and it takes a few minutes. Once the run has finished (check once, not in a loop), the "latest oracle run per suite" line of the Done when block should show every
  trial with reward 1 (`trials` equal to `reward_1`, in `$KIT_CATALOG.cap_evals.harbor_trials`); the dashboard "Coding-agent evals" shows the same run. A trial whose Sandbox couldn't start or download (`infra`) is excluded, not failed, so check the
  dashboard's Reliability page as well as the Job's status. To test a real agent, drop `agent=oracle`; that costs tokens.
  Then check the default suite the same way with `suite=suites/calibrated.yaml,agent=oracle,attempts=1` (10 Terminal-Bench 2.0 tasks; no task
  images: each trial replays the task's Dockerfile, so Sandboxes need outbound access to the Ubuntu package archive). Treat the 10-task
  default suite as a breakage and large-drop canary (anchors, harness crashes, trajectory hacks, and large pass-rate drops) rather than a
  small-shift detector or routine Safe certifier; **Inconclusive** is a common reading on unchanged 10-task runs. Both scheduled runs
  ship paused, because they spend model tokens: the nightly run about $4.30 a night, and the run after a change the same each time (Claude Code only).
  Turning one on is how you accept that cost. Once both checks pass, set `canary_pause_status: "UNPAUSED"` under `bundles.evals` in
  `config/$KIT_ENV/kit.yaml` to start the nightly run, and `change_eval_pause_status: "UNPAUSED"` to run the Claude Code eval Job after
  every applied change (`docs/admin-playbook.md`, "Nightly canary, and runs after a change"); then write the bundle values again (step
  3's block) and deploy `bundles/evals` again.
- **Sessions and online evals** require trace reads. Skip this check in `unavailable` mode. A session appears in `cap_obs.agent_sessions` once its usage row
  and its spans have landed (about 25 minutes; up to an hour on a new trace table). After a `ug claude` or `ug codex` session, or an eval
  run with a real agent, check once after the wait (not in a loop), in your own terminal:
  ```bash
  EVAL_WH=$(databricks warehouses list -o json | jq -r '.[] | select(.name == "cap-evals") | .id')
  databricks api post /api/2.0/sql/statements -o json --json "{\"warehouse_id\": \"$EVAL_WH\", \"statement\": \"SELECT coding_agent, requester_type, count(*) AS sessions FROM $KIT_CATALOG.cap_obs.agent_sessions GROUP BY ALL\", \"wait_timeout\": \"30s\"}" | jq -c '.result.data_array'
  ```
  The Job `cap-session-review` runs each morning (06:00 UTC): every developer session of the last 3 days that the rules flag and
  nobody has reviewed yet, plus a sample of five, goes to the review queue `session-review` in the `cap-evals` experiment, which `KIT_ADMIN_EMAIL` reviews. The eval dashboard's "Online sessions" and
  "Tool use" pages show the same signals for developers and for eval trials (`docs/admin-playbook.md`, "Online evals").
- **Command center:** `databricks apps get cap-admin -o json | jq -r .url` in your own terminal, then open the URL and allow the app
  to act as you (once). Every panel reads with your rights except Parts & access's service table, which the app's service principal
  reads (step 4's grants). So the panels need what you'd need to query the same tables: `SELECT` on the kit's views and tables
  (step 2 lists you in `obs_readers` and `eval_readers`), `CAN USE` on `cap-evals` (workspace admins have `CAN MANAGE` through `admins`),
  read access to `KIT_FOLDER` (`cap-ci`'s home: workspace admins can read it; anyone else needs `CAN_READ` on it from an admin), and `SELECT` on `system.lakeflow` for the Job runs. If the Job runs panel can't read `system.lakeflow`, a metastore admin grants it:
  ```bash
  databricks grants update schema system.lakeflow --json "{\"changes\": [{\"principal\": \"$KIT_ADMIN_EMAIL\", \"add\": [\"USE_SCHEMA\", \"SELECT\"]}]}"
  ```
  The deploy history panel fills in with every install and apply the kit runs itself (one row per stage, in `cap_obs.ci_runs`), and with your CI's runs if you use CI; the secret expiry panel fills in once you record a secret (section 9). Who else may
  open the app: `admin_user` under `bundles.admin` in `config/$KIT_ENV/kit.yaml`, plus workspace admins. For a group, set `command_center_group` at the top of
  `config/$KIT_ENV/kit.yaml` to a workspace group (an account group must be assigned to the workspace first; `users` and `account users` are refused): it gets `CAN_USE` on the app and on
  `cap-evals`. `bundles/core` manages `cap-evals`'s permissions, so a grant made in the UI or the API disappears at the next core deploy. Approving change sets still
  needs direct membership of the approvers group.
- **Sharing:** admins see both dashboards. Other readers need the dashboards shared with them, plus `CAN USE` on the warehouse each one
  queries with the reader's own rights: `KIT_WAREHOUSE_ID` for the usage dashboard, `cap-evals` for the eval dashboard. For `cap-evals`,
  use the bundle (the command center bullet above says why).
- **Usage alerts** (optional, see the costs above): add `alert_pause_status: "UNPAUSED"` under `bundles.telemetry` in
  `config/$KIT_ENV/kit.yaml`, write the bundle values again (step 3's block) and deploy `bundles/telemetry` again. They email `KIT_ADMIN_EMAIL` when the gateway's success rate burns its error budget, time to first
  byte is high, usage rows stop arriving, or one requester sends more than 1,000 requests in an hour (`bundles/telemetry/README.md`).
  Turn them on after the gateway call above has reached the usage table, or the freshness alert fires once on the empty table.
- **Probes and policy checks** (once CI is set up): run `.github/workflows/probes.yml` and, on a pull request touching `policies/**`,
  `policy-accept.yml`.

**Check:** the gateway line shows your ping's requests in `gateway_daily`, and the oracle line shows every trial with reward 1. No gateway
row about 25 minutes after the ping means the call didn't reach the gateway: its status code is in `system.ai_gateway.usage`. Trials
without a reward are the ones the dashboard's Reliability page shows as excluded; any other is a verifier or setup problem to look at first.

### Optional: build a value suite from your own sessions
The Value page in the Command Center makes no value claim until a suite declared with `suite_role: value` has run. To build one from a seeded random sample of your sessions, run these steps in order. Every step is a Databricks Job run or a Command Center action, with no local Python and no file to download or upload: each Job reads and writes its own paths under `/Volumes/<catalog>/cap_evals/benchmark_sessions/`. Members of `cap-benchmark-runners-<env>` run the Jobs, except `cap-plan-suite` (steps 1 and 9), which workspace admins run for now. A reviewer answers the review queue, and an approver approves and applies the change sets. `.agents/skills/kit-admin/evals.md` ("Value suite") has the full parameter list.

1. **Pre-register** (Job `cap-plan-suite`, `pool=WL93`, `target_gain=<g>`, `margin=<m>`, `margin_rationale=<why>`, `power=0.80`, `k=5`, `sample_seed=<seed>`, `frame_start=<start>`, `frame_end=<end>`, `run_id` empty). For a first measurement, start with `target_gain=0.10` to `0.15` (10–15 points): in operating-characteristic simulations against the shipped gate (defining **power** as the Better-verdict rate under a true gain; all sizing figures below are **simulated**), an end-to-end planned suite at **36 tasks** reaches **92.4%** simulated approval rate for a +10-point gain, and at **46 tasks** on `customer_mix`, simulated power is **97.4%** at +10 points (`even`), **87.4%** at +15 points (`hard_only`), and **95.6%** at +20 points (`mixed_tradeoff`); by contrast, a **5-point** even gain (`target_gain=0.05`) needs **110 tasks** to reach **90.0%** simulated power on `customer_mix` and **81.8%** on `live_mix` (at **46 tasks**, simulated power is **53.2%** on `customer_mix` and **82.5%** on `mostly_easy`; at **20 tasks** on `mostly_easy`, **30.5%**). The run output gives `n`, `k` and a `pre_registration_digest`, marked `preview_only: true`: a stand-in until step 9. Use the same seed and window at steps 1, 2 and 9: the digest covers them, and the value adopt (step 11) refuses a draw made under other values.
2. **Draw** (Job `cap-session-review`, `mode=value_sample`, `suite_name=<name>`, `value_sample_size=<N>`, `pre_registration_digest=<digest>`, `value_seed=<seed>` (step 1's `sample_seed`), and explicit UTC `start` and `end` (step 1's `frame_start` and `frame_end`): the population is sessions whose first request is in `[start, end)`, and `end` must be at least 60 minutes in the past. The draw is logged to `<catalog>.cap_evals.value_sample_draws`.
3. **Review** (MLflow Review Queue `session-review`, reviewer): label every queued drawn session's `offline_testable` (`yes`, `no`, or `unsure`).
4. **Export the `yes` sessions** (Job `cap-session-review`, `mode=value_export`, `suite_name=<name>`, `value_seed=<seed>`, `target_n=<n>`). It refuses while a drawn session is unlabelled, and writes `value_exports/<name>/ranked_manifest.json`.
5. **Register each `yes` session** in ascending `sample_rank`. An approver with access to the review queue and benchmark examples opens **Benchmarks → Create from sessions → Pick from workspace**. Choose the `session_review` record for that rank, or enter its ID under **Manual source table** with `cap_evals.session_review` selected. Check the session, turn count and revision. Choose the outcome (`good`, `bad` or `partly`) and keep the random example ID or use an unrelated neutral name. Keep the private session ID out of the example ID, work type, goal and notes. Confirm intake and verify registration under **Recent runs** and saved examples. Use the registered example ID as `primary_example_id` in step 6. Registration uses Job compute without model calls. Session content may include personal data and loaded context.

   **During a rolling upgrade**, pause workspace session imports while the app and `cap-benchmark-intake` worker are on different releases. Check queued and running imports before retrying. The worker rejects a bare session ID, including requests from an old app. Retire direct Job submissions that pass `source_session_id`. After the upgrade, reload the picker or update the HarnessOps CLI, select the session again and explicitly review the current revision. If the content changes or the source becomes unreadable, check the previous run and obtain fresh consent. Never substitute the latest session or replay old Job parameters.
6. **Generate and 3-point prove** (Job `cap-benchmark-generate`, `primary_example_id=<id>`, `example_ids=<id>`, `gen_id`, `task_slug`, `work_type`, `suite_goal`), once per example, until `n` tasks have proved. Each attempt's outcome (`passed`, `E2_fail`, `proof_fail`, or `gen_fail`) is recorded in the example's folder.
7. **Adopt as a plain suite** (Job `cap-draft-change`, `action=adopt`, `change_id=adopt-<name>-plain`, and the example, generation and suite parameters from step 6). Approve and apply the change set on **Change sets**. Calibration needs the suite applied.
8. **Calibrate** (Job `cap-harbor-regression`, `suite=envs/<env>/suites/<name>.yaml`, `attempts=5`). Its run ID is `job-<run id>`.
9. **Plan on the real counts** (Job `cap-plan-suite`, `run_id=job-<step 8 run id>`, `suite_name=<name>`, `sample_manifest_path` set to the step 4 manifest, `sample_seed`, `frame_start` and `frame_end` (the same as steps 1 and 2), `target_gain`, `margin`, `margin_rationale`, `power`, `k`, and a new `value_plan_path` under `value_plans/`). A plan file is never overwritten, so give each calibration run its own path. If `n` is above the number of proved tasks, return to step 5 for the next `sample_rank`.
10. **Re-export** (Job `cap-session-review`, as in step 4), so the manifest carries each attempt's outcome and only proved tasks are adopted.
11. **Re-adopt as a value suite** (Job `cap-draft-change`, as in step 7 with `change_id=adopt-<name>-value`, `value_export_path` set to the step 10 manifest, `value_plan_path` set to the step 9 plan, `overwrite_task=true`, and `installed_digest` as the install record shows it after step 7's change was applied). `overwrite_task=true` is needed because step 7's task is already installed. Approve and apply the change set. It adds `suite_role: value` with the sample record and the plan's fields.

Drafting an adoption starts the 30-day retention clock on the source sessions in `cap_evals.benchmark_examples` (they purge after 30 days, so re-generation needs them before then; adopted suite task files are never deleted).

**Before your first value measurement (cost note):** price your models in `evals/harbor/envs/<env>/prices.yaml` and raise `bundles.admin.max_launch_usd` and `bundles.admin.eval_daily_usd_cap` in `config/<env>/kit.yaml` through a governed change set. A sized two-arm value measurement plus a guard suite is on the order of **~600 trials** (for example, ~50 tasks × 5 attempts × 2 arms plus guard trials); estimate the cost from your own model rates and typical tokens per trial before raising the cap. See [`docs/release-notes.md`](release-notes.md) for the full list of eval-experience changes.

## 7. Optional: task images for the evals
`.github/workflows/sandbox-images.yml` builds `-sandbox` images from the public task images and pushes them to your workspace's
Artifact Registry as `cap-image-publisher` (manual dispatch; `push=true` publishes). It needs:
- `cap-image-publisher` and its secret (step 1), and its application ID in `config/<env>/kit.yaml` (`image_publisher_client_id`);
- your registry and image schema in the workflow;
- a runner that matches the workflow's `runs-on` label and can pull from Docker Hub.

Registry versions can't be deleted, so push only images you've checked. The default and smoke suites don't need them; your own tasks
with a prebuilt `docker_image` do (and the kit's own regression and ablation suites, which only its dev workspace runs).

## 8. Developers' machines
Two ways to get there. With MDM, the policy files are machine-wide and enforced for every user; the strict and tracing tiers are
opt-in (the two READMEs under `policies/`). Without MDM, the kit's installer works per user, in each developer's home folder, and writes
nothing machine-wide, so the policy is advisory there (`docs/developer-machine.md` lists what that leaves out). Try either on a test
machine or container first, not on a laptop that already runs another coding-agent setup. `docs/admin-playbook.md` covers the rest:
models, health, routine work and incidents.

The versions come from `config/$KIT_ENV/client.json` (step 2): `ug` (`ug.tag` and `ug.commit` without MDM, `ug_mdm.commit` with it),
Claude Code (`claude_code`), Codex (`codex`) and the Databricks CLI (`databricks_cli`). Without MDM, the installer reads that file; with
MDM, your package and policy carry its values. The commands below carry the kit's own pins (`config/dev/client.json`,
which config-check keeps them equal to). If yours differ, use yours; for another `ug_mdm.commit`, review the script at that commit and
compute both of its checksums again.

**Runs as:** with MDM, your MDM policy (as root, on each device) and your terminal for the `cap-provisioning` secret; without MDM, each
developer as themselves, on a test machine or container first.

**Changes, costs, undo:** installs `ug`, Claude Code, Codex and the Databricks CLI. With MDM, it also writes the policy files to
machine-wide folders (`/etc/codex`, the `managed-settings.d` folders); without MDM, everything is per user, with the kit's `ug` launcher
and a per-user updater. Each developer signs in with their own identity;
the gateway bills their model tokens, as usual. Undo: the removal steps in `docs/developers.md` ("Remove it"). Everything it touches
on a machine, and what's untested: `docs/developer-machine.md`.

**Done when** (read on one machine, read-only; compare the versions with `config/$KIT_ENV/client.json`):
```bash
echo "ug: $(command -v ug || echo missing)"
echo "claude: $(claude --version 2>/dev/null || echo missing)"
echo "codex: $(codex --version 2>/dev/null || echo missing)"
echo "databricks: $(databricks --version 2>/dev/null || echo missing)"
echo "Codex managed config installed (with MDM): $(test -f /etc/codex/managed_config.toml && echo true || echo false)"
echo "Claude Code MCP allowlist installed (with MDM): $(test -f "/Library/Application Support/ClaudeCode/managed-settings.d/55-cap-mcp.json" -o -f /etc/claude-code/managed-settings.d/55-cap-mcp.json && echo true || echo false)"
echo "the kit's ug launcher (without MDM): $(grep -q 'coding-agent kit' ~/.local/bin/ug 2>/dev/null && echo installed || echo none)"
echo "updater (without MDM): $(launchctl list com.databricks.cap-kit.updater >/dev/null 2>&1 && echo loaded || systemctl --user is-enabled cap-kit-updater.timer 2>/dev/null || echo none)"
```

`cap_obs.agent_sessions` about 25 minutes later (step 6). Without MDM, the launcher line reads `installed` and the updater line `loaded`
or `enabled` after the installer runs; the managed-file lines read `false` unless MDM or an earlier version of the kit wrote them.
**Do.** Pick one of the two paths below.

### With MDM (macOS; the easiest way if you have one)
Databricks' [MDM rollout](https://docs.databricks.com/aws/en/ai-gateway/coding-agent-rollout): an MDM policy runs `ug`'s provisioning
script as root once a day. It installs `ug`, the Databricks CLI, Claude Code and Codex under `/usr/local`, then runs
`ug configure --global` with a short-lived `cap-provisioning` token. That writes each agent's machine-wide settings (gateway, models,
the auth helper) and the workspace policy `/etc/unitygateway/managed-settings.json` from the config you published in step 4, so a
change you publish reaches every device at its next daily run. Developers sign in as themselves.

1. **Mint `cap-provisioning`'s secret** with only the two read scopes and a short lifetime. It goes into the MDM policy, where local
   users can read it with `ps` while the script runs, so it can read the config and list models but not call a model:
   ```bash
   databricks service-principal-secrets-proxy create $CAP_PROVISIONING_ID -o json \
     --json '{"lifetime": "2592000s", "scopes": ["ai-gateway:read", "unity-catalog:read"]}' | jq -r .secret | pbcopy
   ```
2. **Pin the script.** `ug`'s `scripts/mdm/macos-provision.sh` reinstalls `ug` from its default branch on every run; the kit pins it to
   `ug_mdm.commit` with a one-line edit:
   ```bash
   UG=83d9e3b5938506ed06474a26d299c5783cf0cb68
   curl -fsSL -o macos-provision.sh "https://raw.githubusercontent.com/databricks/unity-gateway/$UG/scripts/mdm/macos-provision.sh"
   echo "cb611d9dcb1977a46fbb15724ad30272ad757971b3191f48a1b721ee2635f592  macos-provision.sh" | shasum -a 256 -c -
   perl -pi -e 's#uv tool install --force "git\+\$UG_REPO"#uv tool install --force "git+\$UG_REPO\@'"$UG"'"#' macos-provision.sh
   echo "8e67dc6994fb63b88041f2b4de40fb7395614ddb24604ae4a9796d286e5ce489  macos-provision.sh" | shasum -a 256 -c -
   pbcopy < macos-provision.sh
   ```
   Paste it into your MDM and set up the daily policy as the Databricks page describes. The script is written for Jamf Pro: it reads
   the workspace URL, `$CAP_PROVISIONING_APP_ID` and the secret from Jamf's script parameters 4 to 6 (`$4` to `$6`). With another macOS
   MDM, adapt the same steps: `ug`'s guide (`scripts/mdm/macos-setup.md`) says it needs a script that runs as root with those three
   values as its fourth to sixth arguments. Scope it to a few pilot machines first.
3. **Install the kit's policy files with the same MDM** (a package, before the policy's first run). The environment's own files are
   rendered by Terraform and published to the clients volume after step 4; copy them from there, for example
   `databricks fs cp dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/policies/codex/$KIT_ENV/model-catalog.json .`; the shared tiers are in
   this repository too:

   | Tool | Files (the clients volume's paths, which are the repository's for the shared tiers) | Where they go |
   |---|---|---|
   | Claude Code | `policies/claude/$KIT_ENV/managed-settings.d/55-cap-mcp.json` (the MCP allowlist) and `policies/claude/standard/managed-settings.d/60-cap-standard.json` (the standard tier). Not `50-cap-gateway.json`: `ug` writes the routing itself. | `/Library/Application Support/ClaudeCode/managed-settings.d/` |
   | Codex | `policies/codex/$KIT_ENV/managed_config.toml` (`ug` keeps its analytics-off line and adds its own keys), `policies/codex/$KIT_ENV/model-catalog.json`, and `policies/codex/$KIT_ENV/requirements.toml` (the standard tier with the environment's MCP allowlist) pointed at the shared `ug`: `perl -pe 's#^command = "ug"$#command = "/usr/local/bin/ug"#' requirements.toml` | `/etc/codex/` |

   Also install Claude Code, Codex and the Databricks CLI at `client.json`'s versions into `/usr/local/bin`: the script installs the
   latest of each only when it's missing, and never updates them. A version change in `client.json` therefore means a new package.
4. **Developers** run `UG_SKIP_OS_SETTINGS=1 ug claude` or `UG_SKIP_OS_SETTINGS=1 ug codex` (or export the variable in their shell
   profile); a bare `claude` works too. The first launch opens a browser to sign in to Databricks.

Limits (`docs/gaps.md` 59 to 62): macOS only, because `ug` has no Linux or Windows script yet; on this path Claude Code gets only MCP
services backed by a connection, not internal ones such as Genie One (Codex gets them all), and no workspace skills reach the machine;
`ug` is pinned to a commit after v0.2.1, so it differs from the path below. The kit tested these
steps on Linux in the client container and the macOS script only with `bash -n` (`docs/evidence/m7-mdm-rollout.md`).

### Without MDM
Each developer runs one command, which installs everything per user and keeps it current. It reads what step 4's Terraform publishes
to the volume `$KIT_CATALOG.cap_gateway.clients`: the installer (`clients/install.sh`) and `config/$KIT_ENV/client.json`. Your
developers (`KIT_DEVELOPERS`) can read it (`READ VOLUME`); only `cap-ci` writes it. It runs on macOS and Linux, not Windows. Apart from
temporary files, it writes nothing outside the developer's home folder, and it never asks for a password, so it's advisory: a developer can undo any of it, while the
gateway's grants, rate limits and kill switch still apply. What a machine without MDM doesn't get (a plain `claude` or `codex` isn't
routed, and the MCP allowlist and the policy tiers aren't enforced) is in `docs/developer-machine.md`; where you need those enforced,
use MDM. CI runs the installer on Linux (`.github/workflows/installer.yml`).

1. **Send developers `docs/developers.md`** with your values filled in, and `docs/developer-machine.md` (what the kit changes on their
   machine; it has no values to fill in), from the repository root:
   ```bash
   sed -e "s#<workspace URL>#$KIT_HOST#g; s#<catalog>#$KIT_CATALOG#g; s#<env>#$KIT_ENV#g" docs/developers.md > ~/developers-$KIT_ENV.md
   ```
   It says what they need (macOS or Linux, `curl`, `git`, `tar`, `perl`, Node.js with `npm`, and any recent Databricks CLI) and has
   their two commands:
   ```bash
   databricks auth login --host $KIT_HOST --profile coding-agents
   { databricks fs cat dbfs:/Volumes/$KIT_CATALOG/cap_gateway/clients/clients/install.sh --profile coding-agents || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | bash -s -- --profile coding-agents --env $KIT_ENV
   ```
   Run them yourself first, on a test machine or container; that needs you in `KIT_DEVELOPERS`, as step 0 suggests. Developers launch
   with `ug claude` or `ug codex`.
2. **What it installs.** Per user, in `~/.local`: the Databricks CLI, Claude Code and Codex at `client.json`'s versions, `uv` if it's
   missing, and `ug` at `ug.commit`, in the kit's own folder (`~/.local/share/cap-kit/bin`), with the kit's `ug` launcher in
   `~/.local/bin`. Then it runs `ug configure --profile <profile>` with `UG_SKIP_OS_SETTINGS=1`, which sets up the workspace's models,
   MCP servers and skills and writes nothing machine-wide: `ug`'s workspace policy (`/etc/unitygateway/managed-settings.json`) and its
   Claude Code and Codex managed settings stay unwritten (`ug`'s guide: `managed_settings_skipped` in `src/ucode/managed_files.py` at
   `ug.commit`). With tracing on, even under `UG_SKIP_OS_SETTINGS=1`, `ug configure` also points `~/.codex/config.toml` at a per-user
   LaunchAgent (macOS) or systemd user unit (Linux) relay service, so `ug codex`, bare `codex`, and the Codex app are all traced. The
   Claude Code `"tracing"` tier (the MLflow plugin, `policy_tiers` in `client.json`) is a machine-wide file, so it reaches only machines
   with MDM.

   It never writes machine-wide files, and it doesn't change the ones a machine has: MDM's, another tool's, or those an earlier version
   of the kit installed (listed in `/etc/cap-kit/record`). It says when it finds them, because they outrank the per-user settings; an
   earlier kit's routing file, for example, keeps Claude Code on that file's models until the machine's administrator removes it. When
   ug's own machine policy names another workspace, `ug` refuses launches for this one, and the installer says so. The one takeover it
   asks about, and refuses without a terminal, is `ug` set to another workspace in the developer's own `~/.ucode`. A `claude`, `codex`,
   `databricks` or `ug` it moved aside in `~/.local/bin` is put back by `--uninstall`. The Codex managed files the kit publishes are
   checked by config-check before they're published (`ops/cap_kit_ops/codex_managed_files.py`), not on each machine.
3. **The kit's `ug` launcher.** On `ug claude`, `ug codex` and `ug`'s other launch commands, it reads the published coding-agent
   config's version and `client.json` (both at once, with a 3-second limit), and before the launch it runs `ug configure` when the
   config changed, or the updater when the pinned versions changed (it says so; a failed update launches the installed tools). With no
   change it adds about a second and prints nothing; when it can't reach the workspace it says so in one line and launches. It refuses
   `ug upgrade`, because `client.json` pins `ug`. So a change you publish reaches a developer at their next launch.
4. **The updater.** The installer sets up an updater, a LaunchAgent `com.databricks.cap-kit.updater` on macOS or a systemd user timer
   `cap-kit-updater` on Linux, which runs the published installer with `--update` every 15 minutes and at login (macOS) or boot (Linux).
   It never prompts. It installs the versions `client.json` pins, and runs `ug configure` again when the published config changes (gap
   65), for developers who haven't launched since. It shares a lock with the launcher. An expired sign-in (or a machine that can't reach
   the workspace) brings a notice at most every 6 hours until they sign in again. It pauses while `ug` points at another workspace,
   rather than switching `ug` back. The log is `~/.local/state/cap-kit/update.log` on each machine.

Options: `--no-schedule` (no updater), `--volume <path>` (another copy of the files), `--update` (the updater's mode), `--uninstall`
(this user's tools, launcher and updater; nothing machine-wide). The installer refuses to run as root on macOS, and as root in a home,
`~/.local`, `~/.config` or Node folder that anyone but root can write: developers run it as themselves. Without `--profile`, it runs as
whatever identity the `DATABRICKS_*` environment gives, with `DATABRICKS_BEARER` for `ug`: that's how CI runs it as `cap-probe`, and
how a headless machine would run it as a service principal.

**Fleets that already manage files.** Configuration management on Linux can install the kit's policy files machine-wide, as MDM does
(the table under "With MDM", with the Linux folder `/etc/claude-code/managed-settings.d/`); then they're enforced there, and the installer
leaves them as they are. To install the rest without the installer as well, use the same versions: Claude Code, Codex and the
Databricks CLI at `client.json`'s versions before the first `ug configure` (which otherwise installs the latest of each, the Databricks
CLI machine-wide), and `ug` per user with
`uv tool install --force "git+https://github.com/databricks/unity-gateway@v0.2.1"` (`ug.tag`, the same commit as `ug.commit`), and
`ug configure` with `UG_SKIP_OS_SETTINGS=1` as the installer does. Then nothing updates them: reinstall after each change to
`client.json`, and have developers run `ug configure` again after each config change (gap 65).

**Check:** the versions match `client.json`, and `ug claude` (or `ug codex`) opens a session on the kit's gateway. That session appears in
`cap_obs.agent_sessions` about 25 minutes later (step 6). Without MDM, the launcher line reads `installed` and the updater line `loaded` or
`enabled` after the installer runs.

## 9. Secrets and rotation
- **Rotate** each SP's secret before its `expire_time` (step 1's `list` command). Mint a new secret (step 1's command), replace it wherever
  you keep it, then delete the old one: `databricks service-principal-secrets-proxy delete <SP id> <secret id>`. For `cap-trial`, its
  owner (you, from step 1) replaces the value in place, so the grants stay: step 1's mint pipe, ending in `databricks secrets-uc
  update-secret $KIT_CATALOG.cap_secrets.cap_trial_oauth value --json @/dev/stdin` in place of `create-secret`. Then, once no eval run is
  running, delete the old SP secret: a running Job keeps using the value it read at its start. Per secret, with where its expiry shows
  and how to check it took: the admin playbook's [Rotating secrets](admin-playbook.md#rotating-secrets).
- **Record each secret's expiry** for the admin command center, in your own terminal (step 2 put you in `secret_recorders`, which
  gives `MODIFY` on this one table): after step 4 for the secrets from step 1, and after every mint or rotation. Step 1's `list` command prints each secret's `id`
  and `expire_time`; for each one, with the SP's name and application ID:
  ```bash
  databricks api post /api/2.0/sql/statements -o json --json "{\"warehouse_id\": \"$KIT_WAREHOUSE_ID\", \"wait_timeout\": \"30s\", \"statement\": \"INSERT INTO $KIT_CATALOG.cap_obs.secret_expiry (checked_at, principal_name, application_id, secret_id, expire_time) VALUES (current_timestamp(), 'cap-ci', '$CAP_CI_APP_ID', '<secret id>', CAST('<expire_time>' AS TIMESTAMP))\"}" | jq -r .status.state
  ```
  It prints `SUCCEEDED`. The table is append-only: a secret recorded twice just has two rows, and the command center reads the latest per secret.
- **No other long-lived credentials:** Jobs mint their own runtime tokens, and developers' `ug` sessions use OAuth.
- **If an SP is deleted:** create it again (step 1), put the new application ID in `config/<env>/kit.yaml` (the bundles read it there too), and
  redeploy in the order above. A deleted `cap-ci` takes the model services' owner with it, so re-create the services as the new `cap-ci`
  (gap 46). The new `cap-ci` also needs a Lakebase role on `cap-tfstate` and ownership of the state tables
  (`databricks postgres create-role`, then `infra/terraform/workspace/state-owner.sql`). This path hasn't been tested outside the kit's
  own workspace.

## 10. Remove the kit
**Untested; the first clean-room install will check it.** This deletes:
- the eval history: the tables in `cap_evals` and every run in the `harbor_runs` volume;
- both MLflow experiments, and their traces with the `cap_traces` schema;
- the Terraform state, when the Lakebase project is deleted, which can't be reversed.

Export anything you want to keep first. Without MDM, have each developer remove the installer and its updater first (`docs/developers.md`,
"Remove it"): once the volume is gone, an updater left behind shows a sign-in notice every 6 hours.

Work backwards through the install, in the `cap-ci` terminal from step 3. For step 2 below, also set `PGPASSWORD`, `PG_CONN_STR`,
`TF_VAR_ci_client_secret` and `TF_VAR_environment` as in step 4. A plain destroy doesn't remove everything: Terraform protects the
coding-agent config (it has no delete API, gap 1), the eleven eval tables, the command center's two feed tables, the approvals table, the app actions audit table and the assistant sessions table, and `bundles/core` protects the state project.

1. **Evals and telemetry:**
   ```bash
   for b in evals telemetry; do (cd bundles/$b && . "$KIT_OUT/bundle-vars/$b.env" && databricks bundle destroy -t kit --auto-approve); done
   ```
2. **Terraform.** Take out of its state the protected resources, plus `cap-ci`'s own admin membership and catalog grants: `cap-ci`
   still needs those for step 3, and step 4 removes them.
   ```bash
   terraform -chdir=infra/terraform/workspace state rm restful_resource.coding_agent_config databricks_group_member.ci_admin \
     databricks_grant.catalog_ci databricks_grant.obs_ci databricks_grant.gateway_ci databricks_grant.evals_ci \
     databricks_sql_table.harbor_trials databricks_sql_table.harbor_gate_results databricks_sql_table.harbor_gate_metric_results \
     databricks_sql_table.harbor_integrity databricks_sql_table.harbor_quality databricks_sql_table.harbor_task_quarantine \
     databricks_sql_table.judge_scores databricks_sql_table.faithfulness_answers databricks_sql_table.faithfulness_item_meta \
     databricks_sql_table.benchmark_examples databricks_sql_table.value_sample_draws \
     databricks_sql_table.ci_runs databricks_sql_table.secret_expiry databricks_sql_table.change_approvals databricks_sql_table.app_actions databricks_sql_table.assistant_sessions
   terraform -chdir=infra/terraform/workspace destroy
   ```
   The destroy looks the command center app up by name, so it comes before the app's; if the app is already gone, delete the
   `admin_app_name` line from `config/$KIT_ENV/kit.yaml` first. The coding-agent config stays published and
   points at services that step 3 deletes. If you saved one in step 4, restore it by
   PATCHing it back with the API (`infra/terraform/workspace/coding_agent_config.tf` shows the request; not tested).
3. **The command center and core.** Destroy the app, then unbind core's protected state project, destroy the rest, and delete the
   project:
   ```bash
   (cd bundles/admin && . "$KIT_OUT/bundle-vars/admin.env" && databricks bundle destroy -t kit --auto-approve)
   (cd bundles/core && . "$KIT_OUT/bundle-vars/core.env" && databricks bundle deployment unbind cap_tfstate_project -t kit && databricks bundle destroy -t kit --auto-approve)
   databricks postgres delete-project projects/cap-tfstate
   ```
   If the destroy stops on a schema that isn't empty (step 2 left the eval tables in `cap_evals`, the feed tables in `cap_obs` and the sessions table in `cap_assistant`), delete it with
   `databricks schemas delete $KIT_CATALOG.<schema> --force`, then run the destroy again.
4. **Admin,** in your own terminal:
   - remove `cap-ci` from `admins`;
   - take back its catalog privileges: step 1's `grants update` with `"remove"` instead of `"add"`, and the same for any system-schema grant;
   - delete the kit folder: `databricks workspace delete $KIT_FOLDER --recursive`;
   - delete the SPs (`databricks service-principals delete <id>`, using the `CAP_*_ID` values) and their secrets wherever you kept them;
   - delete the approvers group: `databricks api delete /api/2.0/account/scim/v2/Groups/$CAP_APPROVERS_ID` (its manager or an account
     admin can).
