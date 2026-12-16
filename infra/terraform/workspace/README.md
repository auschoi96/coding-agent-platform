# infra/terraform/workspace

Workspace-level identities and access for the kit: service principals, per-principal Unity Catalog grants
(`databricks_grant`, which is authoritative only for its one principal), and the published coding-agent config. The MCP server in the config is
the Databricks-managed `system.ai.genie_one_mcp`, so no UC connection is needed. A public no-auth server can't sit behind a UC connection (gap 27). The objects it grants on (`cap_*` schemas, org model services) come from `bundles/core`, so deploy that first.

## State

Terraform state lives in the kit's Lakebase Postgres project `cap-tfstate` (declared in `bundles/core/resources/tfstate.yml`),
through Terraform's built-in `pg` backend: database `databricks_postgres`, schema `cap_workspace_dev`. Locking uses Postgres
advisory locks. The password is a Lakebase OAuth credential that lasts 1 hour; mint a fresh one per run.

```bash
EP=projects/cap-tfstate/branches/production/endpoints/primary
HOST=$(databricks postgres get-endpoint $EP --profile <your CLI profile> -o json | jq -r .status.hosts.host)
export PGPASSWORD=$(databricks postgres generate-database-credential $EP --profile <your CLI profile> -o json | jq -r .token)
# The role is your Databricks user name (URL-encode @ as %40), or the SP's application ID in CI.
export PG_CONN_STR="postgres://<role>@$HOST:5432/databricks_postgres?sslmode=verify-full"
export TF_VAR_databricks_profile=<your CLI profile>
export TF_VAR_environment=<environment>
terraform init && terraform plan
```

**Per-environment values** (catalog, workspace and account IDs, warehouse, host, the kit SPs' application IDs, deployers and readers) are
in `config/<environment>/kit.yaml`, which `kit.tf` reads with `yamldecode`. The variable `environment` picks the folder (CI sets
`TF_VAR_environment=dev`). The file's top level holds what more than one layer needs, `terraform:` what only this module reads, and
`bundles:` is the bundles' and skipped here. Copy `config/dev/kit.yaml`, the kit's own dev workspace, and replace every value. Quote each
one: YAML 1.1 reads an unquoted `yes`, `0x1f` or `1e5` as a boolean or a number, which would change an ID without an error.
Below, `terraform.<key>` is a key under `terraform:` in that file.

The plan fails, naming the file and the key, when a required key is missing, a key is unknown (a typo), a value is unquoted or has the
wrong type, or one of the rules on `trace_writers`, `trace_table`, `sensitive_tool_pattern`, `grant_policies`, `secret_recorders` and `pilot_model_service_users` breaks
(the preconditions in `outputs.tf`). The values the views' SQL names must be plain: the catalog letters, digits and underscores, the
workspace ID digits, `trace_table` three such parts (or a backticked part, such as `` `my-cat` ``) or the quoted opt-out
`"unavailable"` described below, and `trace_view_days` 1 to 365.
`modules/bundle-vars` applies the same to the catalog and to the alert thresholds a bundle's SQL uses. The mock plans live in
`tests/terraform/workspace` in the source repository. Follow `tests/README.md` in a disposable checkout to place the fixtures
next to the modules before initialization. The config-check workflow also checks each `config/*/kit.yaml` that way.

**Bootstrap.** The kit's service principals come first, from the admin (`cap-ci`, `cap-probe`, `cap-eval`, `cap-trial`, and
`cap-image-publisher` if eval tasks use custom images). `cap-ci` deploys `bundles/core`, which creates the schemas this module grants
on, the org model services (owned by their creator for good, gap 46) and the Lakebase project that holds this state, and core refers to
`cap-probe` and `cap-eval` (rate limits, experiment and warehouse access), so all of them exist before any of it. The steps are in `docs/quickstart.md`. This module
looks the SPs up by application ID (the `*_client_id` keys in `kit.yaml`), sets their entitlements (`databricks_entitlements`) and grants their
access. Until 2026-11-04 it created them; `removed` blocks keep the dev workspace's SPs when those resources leave the state.

**Only if more than one identity runs Terraform:** after the first `terraform init`, run `state-owner.sql` (replacing `<admin-email>` and `cap-ci`'s application ID with your own appliers) as
the identity that initialized the state. It makes a shared NOLOGIN role own the state schema and table, with every applier a member.
Without it, any other identity fails with `pq: must be owner of table states`. An install where only `cap-ci` runs Terraform doesn't need it
(`docs/quickstart.md`); the kit's own workspace does, because a developer initialized its state.

Use `sslmode=verify-full`. With `require`, lib/pq sends no TLS SNI, and Lakebase rejects the connection (`pq: Connection does not have SNI`).
Don't put the credential on a command line (for example `env -i PGPASSWORD=...`); export it so it stays out of argv and logs.
Run with a clean environment: developer shells export `DATABRICKS_*`, which retargets the provider.

## Identities

The SPs are the admin's (Bootstrap, above): this module looks them up and grants the access below.

**`USE_CATALOG` for people and groups isn't this module's.** The developers, readers and trace writers it grants something to need
`USE_CATALOG` on the kit catalog, which is the adopter's. A `databricks_grant` there is authoritative for its principal: its create
removes every other privilege the principal holds on the catalog, and the plan shows only a create. On the scratch workspace the first
apply took the admin's `ALL_PRIVILEGES` and `MANAGE` (M17 PR-2a-6). So output `catalog_users` lists them, and cap-deploy adds
`USE_CATALOG` where it's missing, add-only, in its bootstrap. On the CLI path that's step 4's block in `docs/quickstart.md`. The old
`databricks_grant.catalog_users` instances are forgotten by a `removed` block, so their grants stay.

**Every apply outside cap-deploy's bootstrap needs that block after it** until apply mode (PR-2b) runs `catalog_access` too: CI's
applies (`terraform-workspace.yml`, dev's included until PR-6b), and any apply from a terminal. Otherwise a principal added to a list
gets its grants inside the catalog but not `USE_CATALOG`, so it can't reach them. kit-admin's access recipes run it.

| Principal | Purpose | Access |
|---|---|---|
| `cap-ci` | Deploys everything: `bundles/core` (so it owns the schemas, model services and the state project), Terraform and the other bundles, from CI | The access listed under CI, below. Lakebase role on `cap-tfstate` (it creates the project in `bundles/core`; see CI, below). In the kit's own workspace its OAuth secret is UC secret `cap_secrets.cap_ci_oauth`; in an installation, keep it where `docs/quickstart.md` step 1 says (a password manager or the CI secret store). |
| `cap-probe` | Calls the gateway like a developer | Consumer entitlement; `USE_CATALOG`, `USE_SCHEMA` on `cap_gateway`, `EXECUTE` on `coding_default`, `coding_fast`, `coding_codex` and the environment's `extra_model_services` (unless killed, see Kill switch); `USE_SCHEMA` and `READ_VOLUME` on the skills schemas `cap_skills_beta` and `cap_skills_stable`; `USE_SCHEMA` on `cap_traces` and `SELECT` plus `MODIFY` on the four `cap_agents_*` tables, as the writer for the optional MLflow tracing plugin's policy check (`policies/claude/README.md`); `READ_VOLUME` on `cap_gateway.clients` (`clients.tf`) |
| `terraform.trace_writers` (default none) | Developers whose sessions the optional MLflow tracing plugin writes | `USE_SCHEMA` on `cap_traces`, `SELECT` and `MODIFY` on the `cap_agents_*` tables. The ingest path needs both, so each writer can read every row (everyone's prompts) unless the trace row filter below hides them; a non-empty list requires it. They also need `USE_CATALOG`, the `workspace-access` entitlement and `CAN_EDIT` on the experiment (`bundles/core`) |
| `cap-image-publisher` | Pushes `-sandbox` images to Artifact Registry | `USE_CATALOG`; `USE_SCHEMA`, `CREATE_VOLUME`, `WRITE_VOLUME`, `READ_VOLUME` on `cap_images`. The admin creates it like the others (`docs/quickstart.md` step 1, only for your own task images). In the kit's own workspace its OAuth secret is UC secret `cap_secrets.cap_image_publisher_oauth`; in an installation, keep it where step 1 says. |
| `cap-eval` | Runs the Harbor regression eval Job (`bundles/evals`) | Workspace access and SQL access (once for MLflow's trace annotation; kept until a run shows nothing else needs it); `USE_CATALOG`; `USE_SCHEMA` + `EXECUTE` on the gateway services; `USE_SCHEMA`, `READ_VOLUME` on `cap_images`; `READ_VOLUME`, `WRITE_VOLUME` on volumes `cap_evals.harbor_runs` and `cap_evals.mcp_cassettes` (offline MCP replay cassettes; `cap-trial` holds zero grant on `mcp_cassettes` because the orchestrator uploads only each trial's single cassette root-owned into its Sandbox); `SELECT`/`MODIFY` on the results table `cap_evals.harbor_trials`, `SELECT` on the view `harbor_trial_usage` (the regression gate reads it), `SELECT`/`MODIFY` on `harbor_gate_results`, `harbor_gate_metric_results`, `harbor_integrity`, `harbor_quality`, `harbor_task_quarantine`, `judge_scores`, `faithfulness_answers`, `faithfulness_item_meta`, `benchmark_examples` and `value_sample_draws`, and `SELECT` on `judge_labels`; `SELECT` on `cap_obs.agent_sessions`, `cap_obs.agent_mcp_call_stats`, `cap_traces.agent_turns`, `cap_traces.agent_mcp_calls` and `cap_evals.harbor_trial_sessions` (the online review and MCP replay Jobs, `trace_views.tf`); `CREATE_TABLE` on `cap_evals` (the review task creates the MLflow evaluation dataset `cap_evals.integrity_review` on its first run). No OAuth secret: the Job uses its runtime token. Its rule set keeps `cap-ci` as manager and gives `servicePrincipal.user` (needed to deploy a Job with `run_as` cap-eval) to `cap-ci` and `terraform.eval_job_deployers`. |
| `cap-trial` | The identity eval trials and their Sandboxes run as: a Sandbox carries its creator's credential and mounts, so an agent under test could use them (gap 76) | Workspace access, because the Sandbox API refuses a consumer (`docs/evidence/m16-cap-trial.md`), and SQL access; `USE_CATALOG`; `USE_SCHEMA` on `cap_gateway`; `EXECUTE` on the org services (unless killed); `USE_SCHEMA` and `READ_VOLUME` on `cap_images` (a Sandbox's creator pulls its image); `USE_SCHEMA` on `cap_evals` and `SELECT` on the SQL MCP eval's fixture view `eval_fixture_discounts`. `CAN_USE` on the `cap-evals` warehouse comes from `bundles/core` (`trial_application_id`). Nothing else: no other volume, trace, result-table or kit-folder grants. If `account users` has `BROWSE` on the kit catalog, it still sees every object's name and metadata. Its OAuth secret is a Unity Catalog secret in a schema the admin owns (`cap_secrets.cap_trial_oauth`, `docs/quickstart.md` step 1), which the eval Jobs read as `cap-eval`: the admin grants `cap-eval` `USE_SCHEMA` on the schema and `READ_SECRET` on the secret, because `cap-ci` can't grant on a secret it doesn't own. |
| `cap-provisioning` (optional, `provisioning_client_id`) | Read the coding-agent config and list models while an MDM policy runs `ug configure --global` on a developer machine (`docs/quickstart.md` step 8) | The workspace-access entitlement only; `USE_CATALOG`; `USE_SCHEMA` on `cap_gateway`; `EXECUTE` on the org services (unless killed), without which `ug` finds no models and configures no agent. Its secret is in every device's MDM policy, so mint it with only the `ai-gateway:read` and `unity-catalog:read` scopes: those read the config and list models, and inference fails with 403 (`docs/evidence/m7-mdm-rollout.md`). In the kit's workspace the developer owns the three kit services, so the developer applied its `EXECUTE` grants on those (gap 46); CI applies them on the `extra_model_services`, which `cap-ci` owns. |
| `terraform.obs_readers` (dev: the developer) | Read the T0 views and the session views (`agent_requests`, `agent_sessions`: no prompts): dashboard viewers and alert owners | `USE_SCHEMA`, `SELECT` on `cap_obs` (`databricks_grant.obs_readers`). In production, use a platform-admin account group. |
| `terraform.transcript_readers` (default none) | Read `cap_traces.agent_turns`: every coding-agent request's prompt, tool calls, tool results and reply | `USE_SCHEMA` on `cap_traces`, `SELECT` on the view (`trace_views.tf`). |
| `terraform.eval_readers` (dev: the developer) | Read the eval results: the eval dashboard's viewers | `USE_SCHEMA` on `cap_evals`; `SELECT` on `harbor_trials`, `harbor_trial_usage`, `harbor_trial_sessions`, `harbor_gate_results`, `harbor_gate_metric_results`, `harbor_integrity`, `harbor_quality`, `harbor_task_quarantine`, `judge_scores`, `faithfulness_answers` and `judge_labels` only — not `faithfulness_item_meta`, `benchmark_examples`, `value_sample_draws` or the `harbor_runs` volume (trajectories hold prompts and code; `harbor_integrity` holds only the text a rule matched, at most 300 characters per finding). |
| `terraform.pilot_model_service_users` (default none) | Per-service pilot groups or users for an org model service before org-wide rollout | `USE_SCHEMA` on `cap_gateway` and `EXECUTE` on only the named service (restricted to its listed pilot principals rather than `model_service_users`; dropped by the kill switch). Keep piloted services out of `coding-agent-config.json` (the plan refuses them there so non-pilot developers never get 403; pilot users select them by name). |

## Trace views (`trace_views.tf`)

`terraform.trace_table` is required. For a configured Unity Gateway trace destination, use the fully qualified table name.
`cap-ci` needs read access. The views join spans to `cap_obs.gateway_requests` by request ID for the session and harness.

If the workspace has no Unity Gateway trace destination, set the following in `kit.yaml`. The value must be quoted,
lowercase and free of extra spaces inside the quotes.

```yaml
terraform:
  trace_table: "unavailable"
```

This opts the kit out of reading gateway spans. A typed, zero-row input keeps the same view schemas and SELECT grants
without creating a table or changing shared gateway tracing. `cap_traces.agent_turns`, `cap_traces.agent_mcp_calls`,
`cap_obs.agent_requests`, `cap_obs.agent_sessions` and `cap_obs.agent_mcp_call_stats` return no observations.
Empty results mean transcript evidence is unavailable. They say nothing about how many requests or tool calls occurred.
Gateway usage and `cap_obs.agent_session_costs` continue to use the usage rows.

The views cover the last `terraform.trace_view_days` days.

| View | One row per | Readers |
|---|---|---|
| `cap_traces.agent_turns` | request: its new prompt or tool results, the tool calls (with arguments) or reply it got, each cut to 4,000 characters, and the flags below | `terraform.transcript_readers` (empty by default), `cap-eval` (the online review Job) |
| `cap_obs.agent_requests` | request, without the text: tool names, argument hashes, skill, MCP and credential flags; tool results' error, denial and unknown-tool flags | `terraform.obs_readers` |
| `cap_obs.agent_session_costs` | session, from the usage rows only (no trace text): tokens, the model that served most of them, and an estimated list cost priced like a Harbor trial (`harbor_trial_usage`) | `terraform.obs_readers` |
| `cap_obs.agent_sessions` | session (`client_session_id`): requests, tokens, tools, MCP calls, skills, tool errors and denials, credential touches, `looped` (the same non-polling call 4+ times in a row), `tool_hallucinations` (calls to a tool the harness doesn't have) | `terraform.obs_readers`, `cap-eval` |

`agent_session_costs` reads only the usage rows, so it doesn't parse any text. `cap_evals.harbor_trial_sessions` (`eval_results.tf`)
joins each Harbor trial to its sessions, so the evals get the same signals.
`terraform.sensitive_tool_pattern` is the credential rule (a Spark regular expression with no quotes or backslashes). The error, denial and
loop rules are in `local.trace_vars`, measured on the kit's own traffic (`docs/evidence/m13-trace-table-evals.md`).

## Eval results (`eval_results.tf`)

`cap_evals.harbor_trials` is an append-only Delta table (`delta.appendOnly`) with one row per Harbor trial, written by both eval Jobs. The view
`cap_evals.harbor_trial_usage` joins each trial to its gateway usage rows on `client_session_id`. It adds an outcome (when the reward doesn't measure the agent, its
failure category: `infra`, `provider`, `verifier`, `config`, `cancelled`, `unclassified` or `no_reward`, with Harbor's earlier failure causes in
the same terms; otherwise `passed`/`failed`), request counts by status, the destination models (fallbacks show up as a
second model) and an estimated list cost: the trial's share of its requester's tokens per day, service and destination model.

`cap_evals.harbor_gate_results` (append-only too) has one row per run of the regression gate: the verdict, the baseline runs and the run's pass
rates, the same values the gate logs to the run's MLflow run. The eval dashboard and the drift alerts (`bundles/evals`) read it instead of
`system.mlflow`, which lags by up to an hour and needs an account-wide grant. A repaired gate task appends a second row for the same run, so
readers take the latest `gated_at` per `run_id`.

`cap_evals.harbor_gate_metric_results` (append-only too) has one report-only row per `(run_id, gated_at, metric_name)` per arm, written only after
the sibling `harbor_gate_results` row succeeds with the exact same `gated_at` timestamp (readers INNER JOIN on `(run_id, gated_at)`). It records
the gate-time metric declaration snapshot (`kind`, `direction`, `range_min`, `range_max`, `unit`, `metric_spec_sha256`), raw paired differences and
95% t-intervals, counts, and `ci_status` without ever altering `harbor_gate_results.verdict`.

`cap_evals.harbor_integrity` (append-only too) has one row per trial scanned by the eval Jobs' integrity task: deterministic rules over the
trial's ATIF trajectory, a verdict (`hack`, `suspicious`, `clean` or `no_trajectory`), the rules that fired and a JSON list of findings. The
gate counts a `hack` trial as failed. A re-scan with changed rules appends a newer row, so readers take the latest `scanned_at` per `trial_id`.

`cap_evals.harbor_quality` (append-only too) has one row per trial scored by the eval Jobs' quality task: scope against the task's reference
change (extra, missed and new files, dependency changes, lines) and the new ruff, Bandit and detect-secrets findings in the agent's changed
files. Report only. A re-score with other tool versions appends a newer row, so readers take the latest `scanned_at` / `scored_at` per `trial_id`.

`cap_evals.harbor_task_quarantine` (append-only too) records task-level quarantines triggered by human `hack_task` reviews and deterministic
re-proof lifts (`oracle >= 1.0`, `nop <= 0.0`, `reward_valid = true` under a new `task_checksum`), with normalized provenance (`answered_by`,
no raw reviewer emails).

The admin command center's feeds (`command_center.tf`) are two more append-only tables in `cap_obs`, created and owned by `cap-ci` and read
through `obs_readers`' schema-level `SELECT`. `ci_runs` has one row per target per run of `bundles.yml` and `terraform-workspace.yml`, written
by their last step (`.github/actions/record-ci-run`, as `cap-ci`): the commit, the result and the plan's counts. Not the scheduled probes,
whose health is already in the usage rows, because every write wakes a SQL warehouse. `secret_expiry` has one row per kit service
principal's OAuth secret, never a value: the admin who mints a secret (`terraform.secret_recorders`, `MODIFY` on the table) records its expiry
from the mint response. `cap-ci` can't list secrets: that needs the SP manager role, which only the admin holds. With `admin_app_name` set, the command center app's own service principal gets `USE_CATALOG` and `USE_SCHEMA` plus
`READ_METADATA` on `cap_gateway`: enough to list the org model services and read their grants, and nothing more (no `EXECUTE`, no `MANAGE`).
Leave it null until the app exists, or every plan would fail looking it up.

Adding a column alters the table in place, and the provider refuses a column type change at plan time. The provider creates managed Delta
tables with `CREATE OR REPLACE`, so all sixteen protected tables have `prevent_destroy`: a plan that would replace one fails. **If Terraform state is lost,
import the tables before any apply** (`terraform import databricks_sql_table.harbor_trials <catalog>.cap_evals.harbor_trials`, and the same for
`harbor_gate_results`, `harbor_gate_metric_results`, `harbor_integrity`, `harbor_quality`, `harbor_task_quarantine`, `judge_scores`, `faithfulness_answers`,
`faithfulness_item_meta`, `benchmark_examples`, `value_sample_draws`, `cap_obs`'s `ci_runs`, `secret_expiry`, `change_approvals_v1`
(`databricks_sql_table.change_approvals`) and `app_actions_v1` (`databricks_sql_table.app_actions`), and `cap_assistant`'s `assistant_sessions`). An apply without the import would replace the history with an empty table.

`cap_obs.change_approvals_v1` (`change_approvals.tf`, M17 PR-2b) is also create-only (`ignore_changes = all`): an update would alter it,
which cap-deploy's approval check refuses for good. `terraform-workspace.yml` fails any PR plan with an action on it other than create,
no-op or read, and dflook applies only the plan the PR approved.

## Client files (`clients.tf`)

The volume `cap_gateway.clients` holds what developer machines install: `config/<environment>/client.json` (the pinned `ug`, harness and
Databricks CLI versions) and the environment's policy files, under their repository paths. `model_service_users` and `cap-probe` get
`READ_VOLUME`; `cap-ci` owns the volume and is the only writer. A file is uploaded again when its contents change (`md5`). The volume is
here, not in `bundles/core`, so the volume, its files and its grants are created in one apply.

## Skills (`main.tf`, `skill_readers`)

`model_service_users` and `cap-probe` get `USE_SCHEMA` and `READ_VOLUME` on `cap_skills_beta` and `cap_skills_stable` (when `terraform.beta_skill_users` is set, `cap_skills_beta` goes to `beta_skill_users` and `cap-probe` instead of `model_service_users`), enough for the
calls `ug configure` makes to download a skill: `USE_SCHEMA` reads a skill's metadata, and `READ_VOLUME` on the schema reaches every
skill version's files, so a new version needs no new grant. Without `READ_VOLUME` listing and downloading fail with "no such directory" and
"file does not exist", not a permission error. `cap-ci` owns the schemas and publishes (`.agents/skills/kit-admin/change.md`). Tested on
a catalog with customer storage (`docs/evidence/m15-skill-readers.md`); on Databricks default storage nothing can be published yet
(gap 41).

## Kill switch

To cut every consumer off an org model service, add its name to `config/<environment>/kill-switch.json` in a PR:

```json
{ "killed_model_services": ["coding_fast"] }
```

When the PR merges, CI removes every `EXECUTE` grant this module manages on that service. Remove the name in another PR to restore them.
A name that isn't one of the module's services fails the plan, so a typo can't leave the service live.

- **Why revoke, not DENY:** Unity Catalog DENY policies can deny only `MANAGE ACCESS CONTROL`, not `EXECUTE`.
- **Who keeps access:** the service owner and metastore admins. So do grants made outside this module, since `databricks_grant` is
  authoritative only for its own principal. `databricks grants get model_service <catalog>.cap_gateway.<service>` lists them.
- **Timing:** Databricks says privilege changes "can take a few minutes to propagate". In the kit's test, calls were refused from
  35 s after the apply finished. Callers get `404 NOT_FOUND` ("does not exist"), not `403`. Details: `docs/evidence/m2-kill-switch.md`.
- **MCP servers:** `system.ai.genie_one_mcp` lives in `system.ai`, which the kit doesn't grant on. To kill it, remove it from
  `mcp_servers` in `config/<environment>/coding-agent-config.json`. `ug` removes servers the config no longer lists the next time it
  reconciles (`unity-gateway@5f72236` `agents/claude.py` L1048–1067, L1118–1130). How soon that happens on real clients is an M3 check.
- **Not covered: direct `system.ai` models.** By default, all account users have `EXECUTE` on `system.ai`
  ([Govern model services](https://docs.databricks.com/aws/en/ai-gateway/govern-model-services)). So anyone can call those models past
  the org services; in dev, `cap-probe` got 200 from `system.ai.claude-haiku-5-5` (`docs/evidence/m4-omnigent.md`).
  - To close that path, a metastore admin removes `account users`' schema-level `EXECUTE` on `system.ai`, after tag-keyed GRANT policies (below) allow what users may still call.
  - Model services run with their owner's rights, so the services' owner (`cap-ci`) then needs `EXECUTE` on each backing model.
  - The kit doesn't change `system.ai` grants.

## ABAC GRANT policies (off by default)

`terraform.grant_policies` is a map of tag-keyed `EXECUTE` policies (`databricks_policy_info`, `POLICY_TYPE_GRANT`). It is empty, so the plan
creates nothing. Example (values are yours):

```yaml
terraform:
  grant_policies:
    grant_approved_mcp_services:
      schema: "system.ai"
      for_securable_type: "MCP_SERVICE"
      to_principals: ["account users"]
      when_condition: "has_tag_value('access_status', 'approved')"
```

- **Tried on a kit-owned schema, not on `system.ai`.** On 2026-11-02 a policy on `cap_gateway` gave a service principal a tagged model service
  after 56 to 83 s, and removing the tag refused it on the next call (`docs/evidence/m2-abac-grant-policy.md`). The Terraform resource was planned, not applied.
- **The tag must already exist.** The module never creates a governed tag, because the account has a hard limit on tag policies (a create failed at 1121 in dev).
  A tag created seconds earlier may not be visible to the policy yet; retry.
- **Policies add access, never remove it,** so a policy does not undo the kill switch: remove the tag as well.
- **Before pointing one at `system.ai`,** read `docs/admin-playbook.md` section 3. Removing the default `EXECUTE` there affects every account user. Defining a policy on `system.ai` needs `MANAGE` on that schema or its ownership (docs); the kit's identities were never checked for it.

## Trace row filter (off by default)

The MLflow tracing plugin's writers need `SELECT` and `MODIFY` on the `cap_agents_*` tables, so they could read everyone's prompts.
`terraform.trace_row_filter_function` turns on an ABAC row filter policy (`databricks_policy_info`, `POLICY_TYPE_ROW_FILTER`) on schema `cap_traces`
that hides every row from `cap-probe` and `terraform.trace_writers`, except `terraform.trace_readers`. Writers still write.

```yaml
terraform:
  trace_row_filter_function: "<catalog>.cap_traces.cap_trace_hide_rows"
  trace_readers: ["<your trace analysts group>"]
  trace_writers: ["<your developers group>"]   # a non-empty list fails the plan without the function
```

Create the function once, as a user who can create functions in the schema (Terraform has no resource for a SQL function):
`CREATE FUNCTION <catalog>.cap_traces.cap_trace_hide_rows() RETURNS BOOLEAN RETURN FALSE`.

- **Tried on 2026-11-02, with a differently named policy and function** (`docs/evidence/m5-trace-row-filter.md`). The policy API took it with no governed tag; the filter
  hid the rows from the developer within 2 s; a Claude Code session exported by `cap-probe` still landed (table version 1 to 2, two spans) while
  `cap-probe` was in the filter's list.
- **Applied through CI and reverted on 2026-11-03** (#47 to #49, same evidence file). The policy came back with the declared fields; a writer saw 0 rows about 20 s
  after the apply; a principal in both `trace_writers` and `trace_readers` reads everything (the exemption wins); `cap-probe`'s ingest kept working.
- **Give the deployer `EXECUTE` on the function** when you create it. Catalog `MANAGE` doesn't include it; the trial granted it to `cap-ci`, and whether the
  policy apply fails without it was not tried.
- **Owners and workspace admins are not exempt.** The developer owns the tables and was filtered too. List everyone who must read in `trace_readers`, or nobody can.
- **Writers cannot read their own traces either.** The spans carry no trusted per-user column, so the filter hides by principal, not by row owner.
- **`MODIFY` still lets a writer change or delete rows,** including other people's. This policy does not address integrity.
- **The policy covers every table in `cap_traces`** for those principals, including the eval and harbor tables, which they have no grants on anyway.

## CI (`.github/workflows/terraform-workspace.yml`)

PRs get a plan comment (`dflook/terraform-plan`). A merge to `main` applies the plan approved in the PR (`dflook/terraform-apply`), so changes
must go through a PR. Direct pushes to `main` that touch these paths fail at apply. CI runs as `cap-ci`, which needs:
- workspace admin (`databricks_group_member.ci_admin`), to manage SPs and publish the coding-agent config;
- `USE_CATALOG`, `USE_SCHEMA`, `CREATE_SCHEMA`, `MANAGE` on the kit catalog (`databricks_grant.catalog_ci`; `bundles/core` creates the schemas);
- `CREATE_SERVICE` on `cap_gateway`, to create the org model services that `bundles/core` declares (`databricks_grant.gateway_ci`);
- `USE_SCHEMA`, `CREATE_TABLE` on `cap_obs`, to create and own the T0 views (`databricks_grant.obs_ci`). It reads the system tables they select from (`SELECT` on `system.ai_gateway` and `system.billing`), which a metastore admin grants.
- `USE_SCHEMA`, `CREATE_TABLE` on `cap_evals`, to create and own the eval results table and view (`databricks_grant.evals_ci`).
- a Lakebase role on `cap-tfstate`: the one it gets for creating the project (`bundles/core`), or in dev, where a developer created it, the dev target's `postgres_roles.cap_tfstate_ci` plus membership in `cap_tfstate_owner` (`state-owner.sql`).

In a terminal / Git CI installation, mint `cap-ci`'s OAuth secret straight into your CI secret store (`docs/quickstart.md` step 1). If you also keep a copy in a Unity Catalog secret, a repo admin can copy it to the repo secret without printing it (unset CLI debug logging first):

```bash
unset DATABRICKS_LOG_LEVEL DATABRICKS_LOG_FILE
databricks api get "/api/2.1/unity-catalog/secrets/<catalog>.cap_secrets.cap_ci_oauth?include_value=true" \
  --profile <admin-profile> -o json | jq -r .effective_value \
  | gh secret set DATABRICKS_CLIENT_SECRET --repo <owner>/<repo>
```

Secrets minted per `docs/quickstart.md` step 1 expire after 90 days (`7776000s`). Rotate before expiry by minting a new secret straight into your CI secret store (or into the UC secret and re-running the copy pipe above), recording its expiry (`docs/quickstart.md` section 9), and deleting the old SP secret.

### Runner

If your workspace has an IP access list or Private Link that blocks GitHub-hosted runners (`Source IP address: … is blocked by Databricks IP ACL`), register a self-hosted runner inside an allowed network and set the workflow's `runs-on` labels to match.

For containerized runners, the official `actions/runner` image can run with host Docker mounted for dflook's container actions. Keep the work directory at the same path on the host and inside the runner container so action containers mount the workspace correctly:

```bash
IMG=ghcr.io/actions/actions-runner:2.338.2
SOCKGID=$(docker run --rm -v /var/run/docker.sock:/s --entrypoint stat $IMG -c %g /s)
docker run --rm --user 0 -v /tmp/cap-runner:/tmp/cap-runner --entrypoint bash $IMG -c "mkdir -p /tmp/cap-runner/work && chown -R 1001:1001 /tmp/cap-runner"
export ACTIONS_RUNNER_INPUT_TOKEN=$(gh api -X POST repos/<owner>/<repo>/actions/runners/registration-token --jq .token)
docker run -d --name cap-gh-runner --group-add "$SOCKGID" -v /var/run/docker.sock:/var/run/docker.sock -v /tmp/cap-runner:/tmp/cap-runner \
  -e ACTIONS_RUNNER_INPUT_TOKEN --entrypoint bash $IMG -c './config.sh --url https://github.com/<owner>/<repo> \
  --name <runner-name> --labels <runner-label> --work /tmp/cap-runner/work --unattended --disableupdate --replace \
  && unset ACTIONS_RUNNER_INPUT_TOKEN && exec ./run.sh'
unset ACTIONS_RUNNER_INPUT_TOKEN
```

Behind TLS inspection that breaks Docker Hub pulls inside the container runtime, pre-load dflook's base image (`FROM danielflook/terraform-github-actions-base:latest`) from the host:
`crane pull --platform linux/arm64 danielflook/terraform-github-actions-base:latest base.tar && docker load -i base.tar`.
Where network policy blocks `pypi.org` in favor of an internal mirror, dflook's image build fails at
`pip install`. Layer the mirror onto the pre-loaded base, which the build then uses as its `FROM`:
`docker tag danielflook/terraform-github-actions-base:latest cap/dflook-base-upstream:latest`, then build
`FROM cap/dflook-base-upstream:latest` + `RUN printf "[global]\nindex-url = <mirror>/simple\n" > /etc/pip.conf` and tag it
`danielflook/terraform-github-actions-base:latest`.
Remove the runner with `docker rm -f cap-gh-runner`, then delete `<runner-name>` under the repo's Settings → Actions → Runners.
