# Change an installed kit

Everything an admin can change after the install, as repository edits that ship through bundles and Terraform (SKILL.md, "How a
change ships"). `docs/admin-playbook.md` section 6 is the procedure behind most of this file; read it before the first change.

## Before any change
1. Read `~/cap-values.sh` for `KIT_ENV`, `KIT_CI` and `KIT_ROLLOUT`. If there's more than one environment (`config/*/`), ask which. A
   change goes to staging first and reaches production in a second pull request (playbook section 6); offer that order.
2. Make sure the branch starts from an up-to-date main, and that the published config matches the repository (drift check in
   `operate.md`). If it doesn't, stop: someone changed the workspace by hand, and shipping now would overwrite it. Show the difference
   and let the admin decide.
3. Afterwards: static checks (SKILL.md), a short diff summary, the commit after an OK, then shipping and the machines.

Files by environment `<env>`:
- `config/<env>/coding-agent-config.json`: what `ug` gives developers (agents, models, defaults, MCP servers, skills, smart defaults).
- `config/<env>/kill-switch.json`: org services whose grants are cut.
- `config/<env>/client.json`: the versions developer machines get (`ug`, Claude Code, Codex, the Databricks CLI) and, without MDM, the
  Claude Code tiers (`policy_tiers`, default `["standard"]`). Terraform publishes it to `cap_gateway.clients` with the policy files
  below, where the installer reads it (quickstart step 8); the eval Jobs follow it, through the `bundles/evals` target.
- `infra/terraform/workspace/env/<env>.tfvars`: who gets access, extra org services, tracing.
- `bundles/core/resources/model_services.yml`: the kit's three org services, shared by every environment.
  `bundles/core/resources/model_services_<env>.yml`: an environment's own services.
- `policies/claude/<env>/managed-settings.d/50-cap-gateway.json` (routing and the model list without MDM) and `55-cap-mcp.json` (MCP
  allowlist); `policies/codex/<env>/managed_config.toml` (MCP servers) and `model-catalog.json` (Codex's model list and metadata);
  `policies/codex/standard/requirements.toml` (Codex's MCP allowlist, shared by every environment).
- `bundles/admin/`: the read-only command center app (its target, its permissions in `resources/app.yml`, its code in `app/`).

## Models

### See what's available
- **Models a harness can use:** `databricks api get /api/2.1/unity-catalog/model-services -p P -o json` lists every model service with
  `supported_api_types`. Claude Code needs `anthropic/v1/messages` (offer `system.ai.claude-*`), Codex `codex/v1/responses` (offer
  `system.ai.gpt-*`). The kit's own services show `null` there; they're the ones under `<catalog>.cap_gateway`.
- **What each environment offers now:** the `models.model_services` list and `default_models` of each agent in the config.
- **How they're used:** requests, failures and tokens per service and agent from `$KIT_CATALOG.cap_obs.gateway_daily`, list cost from
  `cap_obs.gateway_cost_daily` (by `service_name` and `destination_model`; a fallback shows as a second model), and the latest eval verdict
  per model from `cap_evals.harbor_gate_results` (`operate.md` has the queries).

### Add a governed model (a new org service)
An org service wraps a backing model with a fallback, the kit's rate limits, the kill switch and Terraform's grants. First check that the
repository supports environment services: `grep -q 'variable "extra_model_services"' infra/terraform/workspace/variables.tf`. If it
doesn't, stop and say the repository needs the change that added `extra_model_services` first.

Ask: the harness (Claude Code or Codex); the primary backing model and, if they want one, a fallback (offer them as above, and check
each with `databricks registered-models get system.ai.databricks-<model> -p P`). Without a fallback, requests fail when the primary is
unavailable; the kit's own `coding_opus` in dev has none, by choice, to stay on the latest model. Then a short name (`coding_<something>`: lowercase letters, digits and
underscores); a one-line description; and whether it becomes a default (Claude Code has `default_model` and the per-family slots
`default_opus_model`, `default_sonnet_model`, `default_haiku_model`).

Ship it in two changes, in this order:
1. **The service.** Add it to `bundles/core/resources/model_services_<env>.yml` (create the file if needed), under
   `targets: <env>: resources: model_services:`. `model_services_dev.yml` is the worked example (the kit workspace's `coding_opus`, no
   fallback); `model_services.yml` has the kit's three with fallbacks. Keep the same `parent` and `rate_limits` block, set
   `model_service_id` to the short name, and put your destinations in `routing` (leave out `fallback` if there's none). Ship
   `bundles/core`; read the bundle plan (it should add one service and change nothing else). It's created by `cap-ci`, which owns it for
   good (gap 46). Check: `databricks ai-gateway get-model-service model-services/$KIT_CATALOG.cap_gateway.<name> -p P`.
2. **Access and the client lists.** Add the short name to `extra_model_services` in the tfvars (the variable's own description says to
   do this only after the service exists). Add the full name `$KIT_CATALOG.cap_gateway.<name>` to the harness's `models.model_services` in
   the config, and to its defaults if chosen. For Claude Code, also add it to `availableModels` and `modelPicker.options` (with a label
   that names the backing model) in `50-cap-gateway.json`, and change `model` or the `ANTHROPIC_DEFAULT_*_MODEL` values if a default
   changed. For Codex, add an entry to `model-catalog.json` by copying the existing one and changing `slug` and `display_name`; tell the
   admin to check the reasoning levels against the backing model. Ship Terraform (config and grants), then the machines.

Offer an eval before step 2 (`operate.md`, "Run an eval"): the regression suite with `model` set to the new service and
`baseline_run_ids` set to the last nightly run of the current default, so the gate compares the two.

### Offer a `system.ai` model directly
Put `system.ai.<model>` in the harness's lists (the config, and for Claude Code the drop-in, for Codex the catalog) without a wrapper.
Warn first: the kill switch can't stop it, it has no kit rate limit, every account user with `system.ai` access can call it anyway, and
the kit hasn't tested a direct entry in a client list. The static checks skip direct entries.

### Change an org service's backing model
Edit the service's destinations (and `comment`) where it's defined, and the labels that name the model (the picker `label`, the Codex
`display_name`). The kit's three are in `model_services.yml`, so the change reaches every environment at its next `bundles/core` deploy;
to stage it, add a new service for staging instead, or ship it when every environment should change. Read the bundle plan: the service
must be updated in place, not deleted and recreated (a recreated service loses its grants until Terraform runs again). Clients keep
using the same name, so only the labels need to reach machines. With MDM, a package with the changed Codex catalog (MDM machines
don't get `50-cap-gateway.json`: `ug` writes Claude Code's routing from the published config). Without MDM, Terraform publishes
both files to `cap_gateway.clients` (ship Terraform too), and each developer installs them with `sudo` after the updater's notice.

### Change what a harness shows, or its defaults
Edit the agent's `models.model_services` and `default_models` in the config; for Claude Code keep `50-cap-gateway.json`'s
`availableModels`, picker and defaults in step (the static checks compare them); for Codex the catalog. Ship Terraform, then the
machines. The list is applied by the client only; it limits nothing on the server (playbook section 3, gap 45).

### Remove a model
Reverse order of adding: first take it out of the config, the drop-in and the catalog, and out of `extra_model_services` (Terraform
stops granting and advertising it); then, if the service should go too, delete it from `model_services_<env>.yml` and ship `bundles/core`.
Deleting a service can't be undone in place: a new one under the same name is a new object that needs every grant again. To stop a model
now without deleting anything, use the kill switch (`operate.md`).

### Rate limits
`user_requests_per_minute` (default 120) under `variables:` in the environment's `bundles/core` target applies to every org service there.
Ship `bundles/core`; a change took 80 to 115 seconds to take effect in the kit's test. Spend limits are an account admin's
(`infra/terraform/account`, below).

## Who may use the models
- **Developers:** `model_service_users` in the tfvars (account groups or users). Each one gets `EXECUTE` on every org service the kill
  switch doesn't list. Ship Terraform.
- **Who reads the dashboards, alerts and eval results:** `obs_readers` and `eval_readers` in the tfvars. The quickstart starts both with
  the admin's email; add an account group of platform admins for production (`infra/terraform/workspace/README.md`, "Identities"), and
  for eval reviewers the bundle's `integrity_reviewers` or `session_reviewers` too (the online review; they read developers' prompts). Ship Terraform.
- **Different models for different groups:** the kit's Terraform grants every listed principal every service, so it can't yet; say so,
  and don't grant by hand (rule 4). A second workspace with its own config is the way today.
- **Stop direct calls to `system.ai`:** playbook section 3's five steps, a metastore admin's job, untested on `system.ai` itself. Prepare
  the steps for the admin to rehearse; the kit's `grant_policies` Terraform variable covers step 3.

## Harnesses and their settings
- **Enable or disable a harness, or change the default:** `enabled_agents` and `default_agent` in the config (only
  `CODING_AGENT_CLAUDE_CODE` and `CODING_AGENT_CODEX`). Keep the disabled harness's folders under `policies/` (the static checks read
  them); with MDM, its files stay on machines until an MDM package removes them; without MDM, the installer keeps installing both
  harnesses and their files.
- **Per-harness settings** in that agent's `config`: `http_headers` (a map sent with every request), `smart_routing` (`{"enabled":
  true}`), `tracing` (`{"enabled": true}`: the gateway's own trace export, which the kit has never turned on in its tests and which needs
  the workspace's tracing configuration, a metastore admin's), and `agent_native_settings`. Say that the kit hasn't tested any of these
  before adding one. Ship Terraform.

## MCP servers
**Add one.**
1. Find it: `databricks ai-gateway list-mcp-services --parent schemas/system.ai -p P -o json | jq -r '.[].name'`, or a schema of the
   admin's own; confirm with `databricks ai-gateway get-mcp-service mcp-services/<full name> -p P`.
2. Offer to measure it first (playbook section 6: the eval Jobs' `mcp_servers` parameter with a `variant` naming it, on a component
   suite whose tasks need the server; `operate.md`, "Run an eval").
3. Edit, with `<dashed>` being the full name with dots replaced by dashes (`system.ai.genie_one_mcp` → `system-ai-genie_one_mcp`):
   - the config: the full name in `mcp_servers.names`;
   - `55-cap-mcp.json`: `{"serverName": "<dashed>"}` in `allowedMcpServers`; leave `web_search` there (`ug`'s own server, which the
     static checks exempt);
   - `policies/codex/<env>/managed_config.toml`: a `[mcp_servers.<dashed>]` table like the existing one, with this server's name in
     the `--url` (`<host>/ai-gateway/mcp-services/<full name>`);
   - `policies/codex/standard/requirements.toml`: `[mcp_servers.<dashed>.identity]` with `command = "ug"`, like the existing one (this file
     is shared, so it allows the server in every environment).
4. Ship Terraform, then the machines (all three policy files): with MDM, a package, whose `requirements.toml` has its allowlist pointed at
   the shared `ug` (`perl -pe 's#^command = "ug"$#command = "/usr/local/bin/ug"#'`, quickstart step 8's MDM table), or Codex disables the
   servers; without MDM, Terraform publishes them and each developer installs them with `sudo` after the updater's notice. On the MDM path
   Claude Code gets only servers backed by a connection (gap 59). A `system.ai` server is open to every account user unless `system.ai`
   was locked down; the kit's Terraform makes no grants on MCP services, so a server of the admin's own needs its grants where it's
   defined.

**Remove one (the MCP kill).** Take it out of the config, `55-cap-mcp.json` and `managed_config.toml`; the static checks fail until all
three agree. Ship Terraform and the files (without MDM, the updater runs `ug configure` within 15 minutes; the allowlists wait for each
developer's `sudo`).

## Skills
Follow `skills/README.md` and playbook section 6: a skill version is a folder `skills/<name>/v<N>/<name>/SKILL.md`; a new version is a copy
of the latest, edited; measure the current and the candidate version on the skill's component suite before shipping (`operate.md`, "Run
an eval"); then list `<catalog>.<schema>.<name>-v<N>` in the config's `skills.names`. Say up front: the kit hasn't built publishing a
skill to Unity Catalog, which also needs customer storage behind an external location (gap 41), and skills don't reach MDM machines
(gap 62). Without MDM, the updater runs `ug configure` within 15 minutes of the published change, which installs them.

## Smart defaults and spend limits
- **Smart defaults** (the config's `smart_defaults`): a `budget_id` and `tiers`, each with `spending_percentage` (a fraction from 0 to 1,
  not a percent), `recommended_agent` and `recommended_model`. They need a budget, which an account admin creates. Untested in the kit.
- **Spend limits:** `infra/terraform/account` (one Unity Gateway budget, monthly, USD at list price). The kit only plans and validates it;
  prepare the values and the plan for an account admin to apply.

## Policy tiers and tracing
- **Standard tier:** every machine (quickstart step 8's tables list the files).
- **Strict tier:** `policies/claude/strict/managed-settings.d/70-cap-strict.json` on the machines the admin names; scope it in the MDM.
  Without MDM there's no per-machine choice: `"policy_tiers": ["standard", "strict"]` in `config/<env>/client.json` gives it to every
  machine of the environment. Ship Terraform; each developer installs it with `sudo` after the updater's notice.
- **MLflow tracing of Claude Code sessions** (prompts and responses in full; playbook section 5 lists what to settle first):
  1. Create the row filter's function once, as the admin, after a yes (`infra/terraform/workspace/README.md`, "Trace row filter"):
     `CREATE FUNCTION $KIT_CATALOG.cap_traces.cap_trace_hide_rows() RETURNS BOOLEAN RETURN FALSE` through the SQL statements API, then
     give `cap-ci` `EXECUTE` on it (the README asks for that grant; catalog `MANAGE` doesn't include it).
  2. In the tfvars: `trace_row_filter_function`, `trace_readers` (who may read every session; owners and admins aren't exempt), and
     `trace_writers` (whose sessions are traced). A non-empty `trace_writers` fails the plan without the function.
  3. Ship Terraform, then the tracing drop-ins from `policies/claude/tracing/` to those people's machines (its README covers the plugin
     fetch). Without MDM, `"tracing"` in `client.json`'s `policy_tiers` puts the drop-ins on every machine of the environment, not only
     the writers'; the installer doesn't fetch the plugin. Writers can't read their own traces, and nothing deletes old ones yet.

## The command center
- **Who may open it:** `admin_user` in the `bundles/admin` target, or a `group_name` entry under the app's `permissions` in
  `bundles/admin/resources/app.yml`; workspace admins always can. Ship `bundles/admin`. A viewer who isn't a workspace admin also needs
  `CAN_READ` on `KIT_FOLDER` (`cap-ci`'s home; quickstart step 6, "Command center") and `CAN_USE` on `cap-evals`: an entry under that
  warehouse's `permissions` in `bundles/core/resources/sql_warehouses.yml` (shared by every
  environment), shipped with `bundles/core`. A grant made in the UI disappears at core's next deploy, which writes the whole list.
- **A page or a query:** that's code; follow `bundles/admin/README.md`, "Changing it". After a query change, the admin regenerates the
  committed result types with their own profile (the app's service principal can't read the tables). With `KIT_CI=github` the pull request
  runs the app's checks (`admin-app.yml`).
- **Shipping:** `bundles.yml` deploys `bundles/admin` and then runs `bundle run cap_admin`, which ships the code. From a `cap-ci`
  terminal, hand over both: a deploy alone ships new code only when the app's settings change.
- **Recreating or renaming the app** gives it a new service principal: ship `bundles/admin` first, set `admin_app_name` to the name if it
  changed, then Terraform, so the read-only grants follow.

## Alerts, the eval schedule and client versions
- **Usage alerts:** `alert_pause_status` and the thresholds (`success_slo`, `ttfb_p95_ms`, `usage_freshness_minutes`,
  `runaway_requests_per_hour`, …) under `variables:` in the `bundles/telemetry` target; turning them on costs warehouse time (quickstart).
  Ship `bundles/telemetry`.
- **Runs after a change:** `change_eval_pause_status` in the `bundles/evals` target (`cap-evals-on-change`; playbook, "Nightly canary,
  and runs after a change"); with it unpaused, every change in this file ships with an eval run, so don't start one by hand as well.
- **Nightly canary:** `canary_pause_status` and `canary_cron` in the `bundles/evals` target; reviewers in `integrity_reviewers` there and
  in the tfvars' `eval_readers`. Ship `bundles/evals` (and Terraform for readers).
- **Harness and `ug` versions:** playbook section 6, "Change a harness or `ug` version". Edit `config/<env>/client.json` (staging first)
  and run the static checks: the step "Client pins agree with config/<env>/client.json" names every copy that must change with it, which
  for the admin's environment is `claude_code_version` and `codex_version` under `variables:` in its `bundles/evals` target. It also fails
  when the pinned Claude Code, Codex or Databricks CLI is older than the pinned `ug`'s minimum, because `ug` would then upgrade it to the
  latest release by itself: offer a newer version, not a way around the check. Leave the kit's own copies alone (`config/dev`, and
  `clients/Dockerfile`, `evals/harbor/harbor_job.py`, `docs/toolchain.md`, quickstart step 8 and the workflows' `databricks/setup-cli`
  commits, which follow it; rule 7). For a new Codex version, say the model catalog may need rebuilding (`policies/codex/README.md`,
  "Model catalog"). Ship `bundles/evals` and Terraform, which publishes `client.json`, and run both eval Jobs after the deploy
  (`operate.md`, "Run an eval"). Then the machines. Without MDM, nothing to hand over: each machine's updater installs the new versions
  within 15 minutes of Terraform's apply, which is why the change goes to staging first; ask the admin to check a pilot machine's updater
  log (`operate.md`, "When something breaks"). With MDM, a handoff, since nothing updates them by itself: a package with the harnesses and
  the Databricks CLI at the new versions (and, for a new `ug_mdm.commit`, the pinned script in the MDM policy, both checksums computed
  again from the reviewed script).
