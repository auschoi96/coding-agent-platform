# Admin playbook

For the people who run the kit: how it installs, what to set up once, how changes and evals work, what to do when something breaks, and what the kit cannot do. It states only what was built and tested; anything untested is marked. Each section names the evidence file. Pilot and rollout planning, the per-harness tier table and the terminal quickstart are separate documents (`docs/harness-tiers.md`, `docs/quickstart.md`, `docs/prerequisites.md`, `docs/gaps.md`).

**Install paths:**
- **Primary path — workspace-first (`ops/bootstrap.py` + `cap-deploy`):** Install directly from the Databricks workspace with no terminal and no secret ever seen by a person. The bootstrap notebook does only the steps that need a workspace, metastore or account admin: the kit's service principals and their access, its release store, and the Job that deploys it. Everything else is in the cap-admin app. Its modes are `check`, `install` (which does the old `prepare` steps first) and `upgrade`; the recovery modes (`prepare`, `reopen`, `remove`, `approve`, `apply`, `approvals-table`, `repin`) are in `ops/recovery.py`, from the same release (proved in clean room 4a on 2026-11-27: **17.6 min** from the notebook's import to the live Unity Gateway config — previews already on from an earlier run, about 7 min of it a non-kit detour — with all seven human actions done by **22.9 min**, `docs/evidence/m17-cleanroom-4a.md`). Day-2 changes (config, models, prices, custom tasks, accepted runs) use governed change sets: draft the change with the `kit-admin` skill or `changes.py`, then plan, approve, and apply directly in the `cap-admin` Command Center (`Change sets` page) with human OBO Delta approvals (or in the recovery notebook's `approve`). When you approve, you can link the eval run you relied on: type its gate `run_id` (as the Evals page shows it) in the optional "Eval run this approval relied on" field, or the recovery notebook's `verdict` widget. It's checked to exist and kept with the approval, and the change's deploy rows (`cap_obs.ci_runs.change_id`) name the change, so the two can be read together. Upgrades to new releases follow the same loop: run mode `upgrade` with the new release's anchor in the bootstrap notebook (it stores the release, drafts the upgrade, resets the deployment Job and plans it), then approve and apply in the Command Center (the Job reset needs the notebook, so upgrades start there).
- **Second path — terminal / Git CI (`docs/quickstart.md`):** Install and operate from a repository clone with `databricks` CLI, Terraform 1.17.x, and GitHub Actions CI.

**MVP scope:** Full governed loop (gateway, policy tiers, offline + online evals, regression gate, Command Center) for **Claude Code**. Other `ug`-launched harnesses are governed at the gateway (`docs/harness-tiers.md`). Codex evaluations run on demand. Unity Catalog skills require customer storage (gap 41) and are not pushed on MDM machines (gap 62).

Everything the kit deploys runs on managed Databricks objects (bundles, Terraform, Jobs, alerts) or on your own CI. Nothing it deploys should run on an admin's laptop; local machines run only the developer clients and optional one-off admin commands.

An agent can do most of this with you: the admin skill (`.agents/skills/kit-admin`, in Claude Code or Codex) guides both install paths and every day-2 change below.

## 1. Who does what, once
| Role | One-time work | Why |
|---|---|---|
| **Account admin** | Create the built-in Unity Gateway usage dashboard (Govern > Create Usage Dashboard). Turn on the "Enhanced Unity Gateway" preview, which the unified trace table needs (required). Apply `infra/terraform/account` (spend limits). Optionally enable "Include external model usage" (Beta) so external-model spend counts toward budgets | None of these has an API or Terraform resource except the budget, and none can be done from a workspace (`m5-observability-review.md`, `m2-spend-and-model-policy.md`) |
| **Metastore admin** | Grant the CI principal `SELECT` on `system.ai_gateway` and `system.billing`. If model use must be limited to the org services: restrict `system.ai` (section 3). Set up the unified trace table in Govern > Traces (required for transcript sessions and online review) and let the CI principal read it; who else reads it, a row filter and a retention policy are your choice (the filter for the MLflow plugin's tables is in `infra/terraform/workspace`) | The T0 views read the system tables with their owner's rights; `system.ai` is open to all account users by default |
| **Workspace admin** | In workspace-first mode, run `ops/bootstrap.py` with mode `install` to create the service principals, grants, `cap-trial`'s UC secret, and `cap-deploy-<env>`. In terminal mode (`docs/quickstart.md` step 1), create the service principals, make `cap-ci` a workspace admin, and grant it `MANAGE` (with `USE CATALOG`, `USE SCHEMA`, `CREATE SCHEMA`) on the kit catalog; Terraform then manages their entitlements and access | `cap-ci` deploys everything, so it exists first; it needs workspace admin to manage the other service principals and to publish the coding-agent config (`m1-terraform-workspace.md`, `m17-cleanroom-4a.md`) |
| **Repository admin (terminal / Git CI path only)** | Set the CI and probe secrets in the repo, and register a runner that can reach the workspace (not needed for workspace-first installs) | A workspace with an IP access list blocks GitHub-hosted runners (`m0-runner-reachability.md`) |


## 2. Deploying and the order that works
- **Workspace-first (`cap-deploy`) and CI deploys.** In workspace-first mode, `ops/bootstrap.py` runs `cap-deploy-<env>` as `cap-ci` in Databricks across `core`, `admin`, Terraform, `telemetry`, and `evals`, requiring an empty post-deploy plan on each stage (`m17-cleanroom-4a.md`). In terminal / Git CI mode, `bundles/core`, `bundles/admin`, `bundles/telemetry` and `bundles/evals` deploy as the CI principal on merge to `main`, then a second plan must be empty; `bundles/admin` also gets `bundle run cap_admin`, which ships the command center's code. Terraform (`infra/terraform/workspace`) has its own workflow and applies only the plan a PR approved. A change that needs both lands as two PRs in dependency order (`.github/workflows/bundles.yml`, `infra/terraform/workspace/README.md`).
- **Dependencies.** Terraform grants on objects the bundles create (schemas, model services), the telemetry bundle reads views Terraform
  creates, and the CI principal's own rights come from Terraform. So a first install goes in a fixed order: the service principals (the bootstrap notebook in workspace mode, or an admin in terminal mode), then `bundles/core`, `bundles/admin` (Terraform looks its app up to grant its service principal), Terraform and the other bundles, all as `cap-ci`. The workspace-first path (`ops/bootstrap.py` + `cap-deploy`) rehearsed and proved this full order on a fresh workspace in clean room 4a (17.6 min to live config with previews already on and about 7 min of non-kit detour; all seven actions done by 22.9 min, `docs/evidence/m17-cleanroom-4a.md`). The terminal path (`docs/quickstart.md`) follows the same order from a local checkout.
- **Never deploy from a person's profile.** Bundle state is per deployer. Pin `kit_folder` so replacing the deploying principal does not move
  or recreate kit objects (the variable's comment in `bundles/core/databricks.yml`; `m1-bundle-ci.md` for the CI design). Don't run any
  other bundle command as a person either, `validate` included: it can create the bundle's workspace folders as that person, and a
  later `cap-ci` deploy then fails on their permissions (seen with `bundles/evals` in the kit's own workspace).
- **Read every plan for `delete` or `recreate`** before merging. A dashboard is recreated when its folder changes (`m1-bundle-ci.md`).

## 3. Governing models
| Control | How | Enforced | Evidence |
|---|---|---|---|
| Who may call an org model service | `EXECUTE` grants in Terraform: everyone in `kit.yaml`'s `terraform.model_service_users` on every live service | Server | `m1-terraform-workspace.md` |
| Try a model service with a few people first | `kit.yaml`'s `terraform.pilot_model_service_users`, a mapping of service to principals (`coding_x: ["pilot-devs"]`): only those principals (and the kit's own service principals) get `EXECUTE` on that service, not `model_service_users`. Widen it by moving the service out of the mapping. A change to it is an access change, shown red on the change set's card. A harness reaches a service only when it's also in that harness's model list | Server | `infra/terraform/workspace/main.tf` |
| Rate limits (per user, per service principal, per group) | `rate_limits` on each model service in `bundles/core`. Over the limit returns 429. A change took 80 to 115 seconds to take effect in the test | Server | `m1-probes-t0.md` |
| Spend limits per user, with group overrides | `infra/terraform/account` (one budget). Monthly, USD at list price; blocking is approximate | Server | `infra/terraform/account/README.md` |
| Which models appear in a client | The coding-agent config's `models` and `default_models`. A model is reachable from a harness only when it's in its list and granted; machines without MDM pick it up at the developer's next `ug` launch, or within 15 minutes from the updater (section 5) | **Client only**; it restricts nothing | `m2-spend-and-model-policy.md` |
| **Kill an org service** | The service's kill button on the command center's **Parts & access** page (Models tab) drafts the change set (it adds the name to `config/<env>/kill-switch.json`); approve and apply it. Its restore button drafts the reverse. With a repository, a PR does the same | Server | `m2-kill-switch.md` |

**Kill switch.** The merge removes every `EXECUTE` grant Terraform manages on the service. Callers then get `404 NOT_FOUND` ("does not exist"),
not a 403, so treat a sudden 404 on a kit service as a possible kill. In the test, the first refusal came 11 seconds after the apply and
every call was refused from 35 seconds; a restore settled within 82 seconds. It does not stop the service's owner, metastore admins, or
grants made outside Terraform, and the refused calls do not appear in the usage table. To kill the in-app Command Center assistant alone
without affecting developer coding services, add `"cap_assistant"` to `killed_model_services` in `config/<env>/kill-switch.json` and apply
(dropping the approvers' `EXECUTE` grant on `cap_gateway.cap_assistant`); remove `"cap_assistant"` and apply again to restore it. To kill an
MCP server, remove it from `mcp_servers` in the coding-agent config instead.

**Limit models to the org services (`system.ai`).** By default every account user can run every model in `system.ai`, past the org
services and the kill switch (seen: a probe got 200 from `system.ai.claude-haiku-5-5`). The documented fix is a metastore-admin job. **Not
done or tested on `system.ai`** (the kit does not change its grants; step 3 was tried only on a kit-owned schema), so treat this order as a plan to rehearse, not a
verified runbook:
1. Grant `EXECUTE` on every backing model of the org services (primaries and fallbacks) to the org services' **owner**. A model service
   runs with its owner's rights.
2. Grant `EXECUTE` to your user group on any `system.ai` service you want to keep, for example `system.ai.genie_one_mcp`, which the kit's
   Genie One MCP server uses. GRANT policies do not cover UC functions, so AI Functions need direct grants.
3. Create ABAC `GRANT` policies matched on governed tags for the models users may call: the kit's `terraform.grant_policies` in `config/<env>/kit.yaml`, SQL on
   Runtime 18 LTS or above, or the policies API (no compute needed). Create or choose the governed tag first; the account has a hard limit on tag
   policies, and a brand-new tag may take a few seconds to become visible to the policy. The mechanism was tried on a kit-owned schema
   (grant after 56 to 83 s, removal on the next call); a policy adds access, so it does not undo the kill switch (`m2-abac-grant-policy.md`).
4. Only then remove the default schema-level `EXECUTE` for account users on `system.ai`. Databricks warns that this affects every account user
   and every executable asset in the schema.
5. Check as an ordinary user: an unlisted model is refused, an org service answers, the probes still pass.
A deny policy cannot do this: UC deny policies can only deny `MANAGE ACCESS CONTROL`, not `EXECUTE` (`m2-kill-switch.md`).

**Who owns the org services.** A service runs with its owner's rights and the owner can never be changed. Create each org service as a
principal that will outlive the project. Changing it later means delete, recreate, re-apply the Terraform grants; the bundle state still
matches because it identifies the service by name (`m2-model-service-owner.md`).

## 4. Watching health
| What | Where | Notes |
|---|---|---|
| Everything below on one screen: the nightly canary, gateway success, probe freshness, secret expiry, eval runs and reviews, what each bundle deployed, the CI history, each harness's models and who can call each service, harness versions, sessions, what changed | The command center, app `cap-admin` (`bundles/admin`) | Governed read+write with the viewer's own rights (quickstart step 6 lists what they need): read-only overview and monitoring views, plus governed writes for change-set plan/approve/apply and the Benchmarks session upload/ingest/generate wizard, enforcing human OBO Delta approvals. It links to the dashboards, the Genie space and the eval experiment instead of copying them. Its data lags like its sources: usage rows about 20 to 25 minutes, Lakeflow system tables minutes. The app keeps each query's result for up to 5 minutes per person, so new data shows within about 5 minutes after its source has it. A panel with an "as of …" badge is showing the copy this browser tab saved, while it refreshes. Includes the **in-app kit assistant** (top-bar `Assistant` button / `Cmd+K`, available only to `cap-approvers-<workspace_id>-<env>`): queries install status, change sets, eval verdicts, benchmarks, gateway health, and session aggregates with the viewer's own OBO rights, and can render click-to-confirm proposals for drafting benchmark adoptions or baseline promotions. It never approves, applies, or touches secrets |
| Success-rate burn (1 hour and 6 hours), time to first byte, usage-table freshness, runaway requester | SQL alerts in `bundles/telemetry` | Shipped paused because of their warehouse cost (`alert_pause_status`; `bundles/telemetry/README.md`). Thresholds are bundle variables. Fault-to-alert in the test: 34 minutes (1 hour burn) and 69 minutes (6 hour burn). The usage table's 25 to 27 minute lag is the floor; the rest is waiting for the next evaluation. The other three alerts were tested with threshold faults (they fired at their next 30-minute evaluation, 5 to 15 minutes after the deploy, and cleared at the first evaluation after the restore; `m5-sli-acceptance.md`) |
| The same signals as charts, failures by status code, agent and version mix | "Gateway health" page of the T0 dashboard | Fixed 3 and 7 day windows |
| What happened in one session or on one agent version | Genie space "[cap] Gateway: debug a session" (`bundles/telemetry/resources/genie.yml`) | Reads `cap_obs.gateway_requests` only, so it has no prompt text. `CAN_RUN` is limited to the alert recipient because `requester` holds emails; add your admin group. Spot-checked, not benchmarked: Genie does not always use the saved example queries (`m5-genie-debug-space.md`) |
| Usage, spend, adoption, performance | The **built-in** Unity Gateway usage dashboard | Needs an account admin to create it. The T0 dashboard's usage and cost pages stand in until then (`m5-observability-review.md`) |
| End-to-end check per harness | Scheduled probes (`.github/workflows/probes.yml`) | Rejected requests (403, 404, 429) are not reliably logged, so the usage table alone cannot show them |
| Install drift: a workspace that no longer matches the installed release and inputs (a model service, Job, grant or setting changed by hand) | `cap-deploy-<env>`'s nightly drift check (workspace-first installs), shipped paused; the command center shows its last plan | Plans every stage and records the counts in `cap_obs.ci_runs` (`workflow` `cap-deploy-plan`); it never deploys or applies. Turning it on: below |
| Eval drift: a regression verdict, a missing nightly canary (paused with the canary), eval infra errors | SQL alerts in `bundles/evals` (`resources/alerts.yml`) | Once a day at 11:00 UTC (`eval_alert_cron`), after the canary has finished at the latest. Regression: the gate's latest verdict on any as-shipped run in the last 24 hours is `regression` or `incomplete`. Canary missing: Claude Code, with a nightly run in the last 7 days, has no gated nightly run in 24 hours (paused with `canary_pause_status`; Codex evals are paused). Infra errors: more than 10% of a harness's as-shipped trials excluded in 24 hours, at least 10 trials (`infra_error_rate_max`; it fired at the 2026-11-03 rate of 14%). Each email lists what tripped it: the runs with their verdict and first reasons, the harness with its last gated run, or the harness with its excluded rate. Separately, any failed run of `cap-harbor-regression`, `cap-harbor-codex`, `cap-harbor-terminus`, `cap-record-trials`, `cap-session-review` or `cap-evals-on-change` emails `alert_email` with a link to the run |
| Eval trends: verdicts, pass rate per slot, task grid, excluded trials, cost and time per trial | Dashboard "Coding-agent evals" (`bundles/evals/src/evals.lvdash.json`) | Viewers need `SELECT` from `terraform.eval_readers` in `config/<env>/kit.yaml` and `CAN_USE` on the `cap-evals` warehouse |

**The nightly drift check (off until you turn it on).** In a workspace-first install, the `cap-deploy-<env>` Job has a schedule, daily at
03:30 UTC, shipped paused. Each run plans every stage of the installed release with the applied inputs, exactly as a change set's plan does, and
records one row per stage in `cap_obs.ci_runs` with the plan's counts: any count above zero means something in the workspace changed outside the
kit. It writes nothing else, never deploys or applies, and waits its turn behind any other run of the Job. **Before you turn it on,** run it
once by hand (the Job's **Run now** with `mode` `drift-check`) and check that the command center's Deployments page shows 0 changes for every
stage: a difference already there would be reported every night. The page's headline says what the last plan found: "Nightly check: …; last plan recorded <age>: no drift", or "…: drift in <stages> (<n> add, <n> change, <n> delete)", or "the check couldn't plan <stage>; open its run". (When the page can't read the Job's schedule, it says "Nightly check: unknown", and a plan with no changes reads "(last plan: no changes)".) To turn it on, open the Job's page,
**Schedules & Triggers**, and **Resume**. Or run `databricks jobs update --json '{"job_id": <id>, "new_settings": {"schedule":
{"quartz_cron_expression": "0 30 3 * * ?", "timezone_id": "UTC", "pause_status": "UNPAUSED"}}}'`. Change the hour the same way. The
notebook keeps your choice when it resets the Job, and a removal pauses it.
**Cost:** about 1 minute of serverless job compute per night (measured on the kit's plan runs), plus one start of the kit's SQL warehouse (`warehouse_id` in `kit.yaml`), billed until it
auto-stops. That's (the run's statement time + the warehouse's auto-stop minutes) × its size's DBU rate per hour ÷ 60, each night. No model tokens.

**Usage rollup (`[cap] Usage rollup`).** To keep **Catalog**, **Usage** and **Home** fast without recompiling Delta Sharing system-table views on every page load, the `[cap] Usage rollup` Job (`bundles/telemetry`) atomically overwrites two kit-owned Delta tables in `cap_obs`: `cap_obs.service_usage_7d_rollup` (last 7 days including today UTC) and `cap_obs.service_usage_daily_7d_rollup` (last 7 completed UTC days).
- **Schedule and pause control (`config/<env>/kit.yaml`):** `bundles.telemetry.usage_rollup_cron` defaults to `"0 5 */6 * * ?"` (every 6 hours UTC, 4 runs per day) and `bundles.telemetry.usage_rollup_pause_status` defaults to `"UNPAUSED"`. Change either through a governed change set.
- **Freshness stamps in the Command Center:** **Catalog** (Models tab and model detail panel), **Usage** (Overview workbench and adoption breakdown) and **Home** (spend card) all display **`usage as of <YYYY-MM-DD HH:MM UTC>`**. Before the Job's first run (0 rows), every view shows **`awaiting first rollup`** (never `$0`); trigger **Run now** on `[cap] Usage rollup` (or wait for the next 6-hour run) to populate them. If the latest rollup is more than 12 hours old (twice the 6-hour cadence), every view turns amber and shows **`usage stale since <YYYY-MM-DD HH:MM UTC>`**.
- **Cost (idle workspace at Databricks list price, `$0.70`/DBU for `ENTERPRISE_SERVERLESS_SQL_COMPUTE`):** on a **Small** serverless warehouse (12.00 DBU/h, 10-minute auto-stop, ~0.5 min run → ~2.1 DBU/wake), every 6 hours uses **~8.4 DBU/day (~$5.88/day list)** vs. **~50.4 DBU/day (~$35.28/day)** hourly; on a **2X-Small** serverless warehouse (4.00 DBU/h, 5-minute auto-stop, ~0.5 min run → ~0.37 DBU/wake), every 6 hours uses **~1.5 DBU/day (~$1.03/day list)** vs. **~8.8 DBU/day (~$6.16/day)** hourly. `service_usage_daily_7d_rollup` covers completed UTC days only, so it changes once per UTC day.

**Home change markers and Changes tabs.** The **Home** spend card plots clickable **Changes applied** markers under each completed UTC day on which a change set was applied. On **Changes** (`/changes`), change sets are grouped into **All active**, **Needs you**, **In flight**, **Shipped** (**Shipped changes**, **Deployments**, **History**), and **Out of date** (display-only — nothing is deleted, with no discard or redraft action, and superseded upgrade drafts folded behind **Show them** / **Hide them**).

**When the success-rate alert fires:** open the Gateway health page. Failures by status code show the cause; the version table shows
whether one agent version is the source. In dev, apart from the faults injected for testing, every `400` that counted against the budget was a client or config defect (a
reasoning-effort error, a missing coding-agent-mode header), not an outage. Alerts are late by the usage lag, so a recovery shows up about half an hour after the fix.

**When an eval alert fires:** open "Coding-agent evals". For a regression, the Canary overview page gives the verdict's reasons (a stable
task that broke, or the pass-rate interval below zero), and the Tasks page shows which task changed; read that task's transcripts before
believing it. For infra errors, the Reliability page shows the exceptions; the known one is the agent install timing out at 360 s. For a
missing canary, look at `cap-harbor-regression`'s run history: a failed task, or a `gate` task that never ran.

**Known blind spots:** no alert sees the kill switch's 404s, a policy denial that returns 200 (reported, not verified here: the usage table
has no error-code column), or the budget block (its response is undocumented). The usage table keeps no 403, 404 or 429 rows reliably (`m2-kill-switch.md`, `m1-probes-t0.md`).

**In-app Kit Assistant (`cap-admin`).** In Study Studio and general admin chat, the assistant requests high reasoning effort on every model call, including troubleshooting, change-set drafts and delegated work. Its service, `<catalog>.cap_gateway.cap_assistant`, routes only to GPT-6.3 Astra. If Astra is unavailable, the request fails without switching models. The service stays out of developers’ `coding-agent-config.json` and leaves the agent under evaluation unchanged.
- **After an upgrade** — In **Parts & access → Models**, check that the live `cap_assistant` route shows only GPT-6.3 Astra and no fallback. A remaining fallback counts as drift even when the primary matches.
- **Who can use it:** Only members of the environment's approvers group (`cap-approvers-<workspace_id>-<env>`), using the app's existing OAuth scopes (`sql`, `ai-gateway`, `workspace.workspace:read`). Neither developers (`model_service_users`), `obs_readers`, nor `cap-admin`'s service principal hold `EXECUTE` on `cap_assistant` or table access on its sessions table. It reads the installed inputs and change sets as the signed-in person, so members of the approvers group also need `USE_SCHEMA` on `<catalog>.cap_ops` and `READ_VOLUME` on its `inputs` and `changes` volumes: the bootstrap notebook's `install` and `upgrade` grant these to the group (add-only, never through Terraform), so a new approver gets them by joining the group. An install that never ran the notebook has no `cap_ops` volumes, so the assistant's edit-inputs flow doesn't apply there.
- **What it can and cannot do:** It runs in an isolated subprocess behind a loopback broker with no shell, filesystem, or network tools, using read-only OBO kit tools (session summaries exclude prompt/response bodies). For writes, it can only present a click-to-confirm card, **Proposed Draft Change Set**, for the kinds it knows: benchmark adoption, baseline promotion, input edits, a model service's kill, restore, access or rollback, adding a model service or offering a `system.ai` model, harness models and settings, MCP servers, skills and their versions, smart defaults, and eval prices and suites. Only clicking **Confirm & Draft** launches `cap-draft-change`. It **never** plans directly, approves, applies, types a confirm word, or accesses secrets.
- **Rate limits and cost** — `cap_assistant` allows **30 requests/min per user** by default (`assistant_requests_per_minute` in `bundles/core`). The app allows 10 turns/min per user and one active turn per user. A regular chat turn allows up to six model calls of 4,096 output tokens each in 120 seconds. For background test preparation, each drafting turn allows up to two calls of 12,288 output tokens each in eight minutes. Both have the same maximum total output per turn. A correction may require another turn. Each model call is billed per token. The drawer shows token usage and displays `cost unknown` when pricing is unavailable.
- **If the assistant reaches its reply limit**, the drawer marks the reply as incomplete and shows any validated proposals from that reply. Several tool calls can share a model round. Review each card's scope before confirming it. No change runs automatically. The app saves text and usage when history is available. Cards expire after ten minutes and do not reappear in saved history. Ask for a fresh proposal if the card is missing or the installed settings have changed.
- **For access requests**, name the people and specify which ones need coding models, observability dashboards or evaluation results. The assistant can propose model and reader additions for the same people on one card. The tool checks the names in each combined request against the workspace directory. If any name has no exact match, the tool rejects that entire request. The activity summary counts failed calls. Check the people and roles on the card before confirming. An admin handles approver group membership and workspace permissions separately.
- **Session storage and deletion:** Saved conversations are stored in `<catalog>.cap_assistant.assistant_sessions_v1` (separate from `cap_obs` and `cap_traces`), protected by a mandatory Unity Catalog row filter (`lower(owner_user) = lower(current_user())`) and Delta commit-author verification (`_metadata.row_commit_version` joined to `DESCRIBE HISTORY`). Expired sessions are hidden on read; **Delete conversation** removes the row (Delta keeps table history until `VACUUM`).
- **Gateway traces.** Assistant chat history is saved separately. Gateway request counts and tokens can appear in
  usage data. Prompts, replies and tool inputs may be captured by the gateway irrespective of kit read access.
  To operate without transcript access, set `terraform.trace_table: "unavailable"` in an approved configuration
  change. This removes the trace source from the kit's views. It neither disables gateway capture nor revokes grants.
  Existing session history and uploads are retained. Missing trace evidence cannot support a claim about tool use.
  To resume, verify the destination and permissions, then propose its full table name through the same change process.
  For recovery from a deleted destination, use the recovery notebook from a release supporting this option.
  Draft the edited inputs with the release's `changes.py` and upload the draft for review. The in-app input editor
  cannot change the trace table. Enter the same value for `prepare`, `approve` with an empty confirmation to plan,
  `approve` with the exact confirmation and `apply`. Review the two trace views in the plan.
- **Kill switch:** Add `"cap_assistant"` to `killed_model_services` in `config/<env>/kill-switch.json` and apply to cut off assistant model calls without affecting developer services; remove it and apply again to restore (section 3).

## 5. The client fleet
- **Roll out with MDM where you have one** (macOS; `docs/quickstart.md` step 8): a daily MDM policy runs `ug`'s provisioning script
  (pinned) as root with `cap-provisioning`'s read-only secret, and `ug configure --global` writes each agent's routing and models from the
  published config. A config change you publish reaches devices at the next daily run; policy files still go out as MDM packages: the MCP
  allowlist, the standard tier, optionally the strict and tracing tiers. Rotate `cap-provisioning`'s secret often: it sits in every
  device's policy. On this path Claude Code gets only connection-backed MCP services (gap 59) and no workspace skills (gap 62).
- **Without MDM** (Linux, or macOS without MDM): each developer runs the kit's installer once (`docs/developers.md`, quickstart step 8).
  It reads what Terraform publishes to the volume `cap_gateway.clients`: `config/<env>/client.json` and the environment's Codex model
  list. It works per user and writes no machine-wide file, so the policy is advisory: a plain `claude` or `codex` isn't routed, and the MCP
  allowlist and the policy tiers aren't enforced (`docs/developer-machine.md`). The kit's `ug` launcher checks before each `ug claude` or
  `ug codex` and applies a changed config or changed pins first; the updater runs every 15 minutes and at login or boot, for developers
  who haven't launched since. A developer can undo any of it, while the grants, rate limits and kill switch still apply. CI runs it on
  Linux (`installer.yml`); the macOS paths and the schedule aren't run there. Each machine's log is `~/.local/state/cap-kit/update.log`.
  Windows isn't covered by either path. The volume is the root of trust for these machines: the updater fetches the published installer
  and runs it every 15 minutes, with no signature or pinned checksum, so whoever can write `cap_gateway.clients` runs code on every
  enrolled developer machine. Keep write access to it to `cap-ci` alone (Terraform grants developers `READ VOLUME` only).
- **Either way:** the versions are `config/<env>/client.json`'s: `ug`, Claude Code, Codex and the Databricks CLI (quickstart step 8).
  The MDM package and policy carry its values; without MDM the installer reads the file. `policies/claude/README.md` and
  `policies/codex/README.md` list the files.
- **Tiers.** Standard: no bypass mode, managed hooks and MCP allowlist only, no external marketplaces, no bundled skills (so the skills you roll out keep their place in the model's skill listing, section 6), and the model cannot read Databricks credential files. Strict adds
  managed-only permission rules and no Remote Control. `policy-accept.yml` tries to undo each setting as a user on every PR.
- **Optional MLflow tracing tier** (Claude Code): a managed, force-enabled plugin writes finished sessions, **prompts and responses in
  full**, to the `cap-coding-agents` experiment's Unity Catalog trace tables. Before turning it on for people:
  - the writer needs the `workspace-access` entitlement, `CAN_EDIT` on the experiment and `SELECT` plus `MODIFY` on the four `cap_agents_*`
    tables (Terraform `trace_writers`, empty by default);
  - **`SELECT` lets a writer read every row** unless the trace row filter hides them: set `trace_row_filter_function` and list the people who
    analyse traces in `trace_readers` (Terraform; a non-empty `trace_writers` fails the plan without it). The filter hides by principal: writers
    write but read nothing, not even their own sessions, because the spans table has no trusted user column. Owners and admins are not exempt.
    `MODIFY` still lets a writer change or delete rows. A retention policy is not built;
  - the plugin is fetched once per machine by an admin or bootstrap step; a headless session does not fetch it.
  Evidence: `m5-client-tracing.md`.
- **Auth.** People sign in as themselves: with MDM at the first launch, without MDM with `databricks auth login` before the installer (its
  `ug configure` uses that profile), and again when the sign-in expires (without MDM, the updater's notice says so). Headless use needs a
  service principal and a bearer.

## 6. Rolling out a change: staging, evals, production
- **One installation per environment.** Install the kit once per workspace from the same repository (`docs/quickstart.md` with
  `KIT_ENV=staging` in the staging workspace, then `KIT_ENV=prod`). Each has its own `config/<env>/` (client versions included),
  `config/<env>/kit.yaml`, which the bundles read too (its client files are rendered from that folder; the bundles deploy their
  generic `kit` target with its values, `infra/terraform/workspace/modules/bundle-vars`). A change lands in staging first, by pull request, and reaches production
  in a second pull request that makes the same change in the `prod` files. Roll back by reverting the pull request. The coding-agent config is one per
  workspace, so there are no cohorts inside a workspace: the staging workspace is the canary.
- **What a change touches:**

  | Component | Version | Where it's defined | What ships it |
  |---|---|---|---|
  | Model | the model service and its routing | `bundles/core` (`model_services`; your own services under your target, as in `resources/model_services_dev.yml`, with their names in `terraform.extra_model_services` in `config/<env>/kit.yaml` so the grants follow) and `config/<env>/coding-agent-config.json` (`enabled_agents[].config.models`; the Claude Code drop-in and the Codex catalog follow it, rendered by Terraform, with labels from `kit.yaml`'s `model_labels`) | bundles and Terraform CI |
  | MCP server | its Unity Catalog name (gap 63) | the MCP service (a `system.ai` one, or yours in `bundles/core` `mcp_services`); `mcp_servers.names` in the config (Claude Code's allowlist, Codex's server table and Codex's allowlist `policies/codex/<env>/requirements.toml` follow it, rendered by Terraform) | Terraform CI; the allowlists by MDM package (without MDM there's no allowlist on the machine) |
  | Skill | a folder, `skills/<name>/v<N>`, published as the Unity Catalog skill `<name>-v<N>` (`skills/README.md`) | `skills/`; `skills.names` in the config | Terraform CI (publishing to Unity Catalog is blocked in the kit's own workspace, gap 41) |
  | Policy tier | the files | `policies/claude/<tier>`, `policies/codex/standard`; `policy_tiers` in `config/<env>/client.json` names the Claude Code tiers an MDM package installs | an MDM package (without MDM the tiers aren't on the machine; the installer adds a few of the standard tier's settings to each developer's own settings, `docs/developer-machine.md`); `policy-accept.yml` checks it |
  | Harness or `ug` version | the pin | `config/<env>/client.json`, plus the copies config-check names (`bundles.evals` in the environment's `kit.yaml`: `claude_code_version`, `codex_version`, or the bundle's defaults) | bundles CI for the eval Jobs; the MDM package and policy, or without MDM Terraform CI (it publishes `client.json`) and the updater |

  `.github/workflows/config-check.yml` fails a pull request whose config names an MCP server that an allowlist misses, a skill
  version that has no folder, or an org service that `bundles/core` doesn't create for that environment or that Terraform doesn't grant
  (the kit's three, or `extra_model_services`); it also fails a kill switch that names no org service, a Codex catalog whose models
  differ from Codex's list in the config, a Claude Code routing drop-in whose `availableModels`, picker or defaults differ from
  Claude Code's list in the config, any Claude Code drop-in that isn't one JSON object (Claude Code won't start with a malformed one), and any Codex managed file that isn't valid TOML. For client versions, it fails when a copy differs from `config/<env>/client.json` (the
  environment's `claude_code_version` and `codex_version` in `bundles/evals`; for the kit's own `config/dev`, also `clients/Dockerfile`,
  `evals/harbor/harbor_job.py`, `docs/toolchain.md` and quickstart step 8), when the `ug` tag no longer points at `ug.commit`, and when
  the pinned Claude Code, Codex or Databricks CLI is older than the pinned `ug`'s minimum (`ug` would upgrade it to the latest release
  by itself). An environment with a `kit.yaml` but no `client.json` fails too.
- **The canary tests what you ship.** The Claude Code eval Job (`cap-harbor-regression`) gives every trial the published coding-agent config's MCP servers and skills, read
  at run time (Job parameter `shipped_components`, default `config`; a skill `<name>-v<N>` is the folder `skills/<name>/v<N>`). A change
  to the published set is judged like a policy change, against the slot's earlier runs, so a promoted component that breaks a task
  shows up as a regression in the run after the change and the next morning.
  `shipped_components=none` runs without them.
- **Who reads the beta skills.** By default everyone in `model_service_users` (and `cap-probe`) reads both skills schemas. Set
  `kit.yaml`'s `terraform.beta_skill_users` to a list of principals to give `cap_skills_beta` to those (and `cap-probe`) instead, so a
  beta skill version reaches only them; `cap_skills_stable` keeps `model_service_users`. It's an access change, red on the card.
  To give a beta version to everyone, change its name in `skills.names` from `<catalog>.cap_skills_beta.<name>-v<N>` to `<catalog>.cap_skills_stable.<name>-v<N>` by a change set: the apply publishes the same folder to the stable schema, which `model_service_users` read. The beta copy stays, since a published version can't change; out of `skills.names`, nobody is given it.
  A skill's files can't hold direction controls, tag characters or private-use characters. Joiners and other invisible marks that some languages need are allowed, and the approval card shows each one as a visible red code (for example `U+200C`) so you can see it before you approve.
- **Measure a candidate from the command center.** "Measure it first" starts a same-window measurement group of 1 to 3 suites (`value`, `guard`, `diagnostic`) comparing a candidate against `current`, with a pre-registered claim (`Better` or `Safe`) fixed before launch. It's off
  until `kit.yaml`'s `bundles.admin.allow_eval_launch` is `"true"` (a change set). `bundles.admin.max_launch_usd` (default `"25.00"`)
  caps one measurement group's combined estimate across all selected suites and `bundles.admin.eval_daily_usd_cap` (default `"30.00"`) caps a day's; each is a quoted number up to 1000.
  The estimate comes from your prices file (`evals/harbor/envs/<env>/prices.yaml`): an unpriced model counts as `max_launch_usd`.
  A sized two-arm value measurement plus a guard suite is on the order of **~600 trials**, so price your models and raise the launch/daily caps through a change set before your first full value measurement (`docs/quickstart.md`, "Optional: build a value suite from your own sessions"; `docs/release-notes.md`).
  Claude Code eval trials add the candidate model to their trial drop-in's `availableModels` (`58-trial-model.json`), so you can measure a newly installed model service before offering it to developers. In the Measure modal you can build multi-part candidate arms (combining model, skills and add-on tools, with a **What changed what** preset that adds per-part isolation arms and an identical-arm check that refuses arms matching `current`) for both Claude Code and **Codex (`cap_harbor_codex`)** (keeping the `openai/` model prefix for Codex model services). Every finished group renders a 3-line gate card in percentage points (**Decision**, **Guard**, **Diagnostic**) with no provisional verdict while any child is running. Approving a change set with a linked eval hard-blocks on a systematic (>5%) behaviour hack, a **Run void** (`sandbox_void`), a passed canary, an excessive harness crash rate, an unreviewed scanner flag (`awaiting integrity review`), **excessive quarantine** (more than 20% of the non-canary tasks in the run quarantined), or a legacy row predating structured integrity labels; an isolated (at most 5%) behaviour hack requires checking an explicit acknowledgement box in the Command Center (or appending `acknowledging <N> behaviour hack(s)` to the `confirm` widget in the recovery notebook), which is recorded in the approval audit note.
  Starting a launch needs an approver.
  To turn it on, draft that change set and then Plan, Approve and Apply it on **Change sets**. Ask the assistant (**Ask Assistant**), use the
  `kit-admin` skill, or run the `cap-draft-change` Job by hand with **Run now with different parameters**: `action` `edit_inputs`, a new
  `change_id`, `base_release` and `installed_digest` set to the install record's `release` and `inputs_digest`
  (`<kit folder>/.cap-deploy/install.json`), a `note`, and `edits_json`
  `[{"file": "kit.yaml", "op": "set", "path": ["bundles", "admin", "allow_eval_launch"], "value": "true"}]` (`"false"` turns it off).
- **Roll out a new skill or MCP server version.** The eval Jobs give a run's agent the candidate (Job parameters `skills`, a version
  folder relative to the repository root, and `mcp_servers`, Unity Catalog names) and record it with each trial (`harbor_trials.skills`,
  `harbor_trials.mcp_servers`). A run with either needs a `variant` that names the candidate, so it never becomes the as-shipped
  baseline. In the `cap-ci` terminal from the quickstart, from the repository root:
  1. **Make the version:** copy `skills/<name>/v<N>` to `v<N+1>` and edit the copy; for an MCP server, create the new service under a
     new name.
  2. **Measure the current version** on the component's suite (`evals/harbor/suites/components/<name>.yaml`; write one if it has none:
     tasks whose verifier needs the component, so that a run without it fails. The kit's own examples, `release-notes` and `mcp-sql`, are
     under `evals/kit-tests/` in the source checkout, available separately from the standard release):
     `(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle run cap_harbor_regression -t kit --params suite=suites/components/<name>.yaml,skills=skills/<name>/v<N>,variant=skill:<name>@v<N>)`.
  3. **Measure the candidate against it:** the same with `v<N+1>` and `baseline_run_ids=job-<run ID of step 2>`. Its `gate` task
     writes the verdict to `cap_evals.harbor_gate_results`, with its card in `labels`. Read `labels['card.verdict']`:
     - `safe` (or `improvement` in `verdict`, Safe and Better) lets the version go on;
     - `no_breakage` and `inconclusive` both read `no_detectable_change`, and neither is a pass. Quality wasn't shown: no margin set, or
       an interval that can't rule out a drop larger than it. A new component suite starts with no margin until its
       `suites/<name>.profile.yaml` sets `margin` (the kit's example component suites `release-notes` and `mcp-sql` ship `margin: 0.10`).
       Until you set a margin, decide on the card's interval and its MDE.
     - `regression` stops it, and so does `incomplete` until a rerun gives a verdict (or, if the reason says the named baseline doesn't
     match, until you name one from the same suite, harness, effort and Harbor version). Then run the as-shipped suite
     (`suite=suites/calibrated.yaml`) with the candidate and `baseline_run_ids` set to the last canary, so a skill that helps its own tasks
     doesn't hurt the rest.

     Steps 2 and 3 can also run side by side in one Job run, with the parameter `arms`:
     - for example, step 2's parameters plus `arms=[{"name": "next", "skills": "skills/<name>/v<N+1>"}]`;
     - multi-arm runs execute **attempt-by-attempt in interleaved rounds** (`round-01` through `round-NN`, one attempt per arm per round, rotating start order across rounds after round 1 caches tasks) and record `round_id` on `cap_evals.harbor_trials`. Interleaving spreads wall-clock time evenly across arms so time-of-day provider drift cancels out, which changes run order and per-round completion timing compared to running all attempts of each arm in one block;
     - each arm is its own run, with its own rows (`labels.arm`, `labels.comparison`, `round_id`): `job-<run ID>` for the setup you passed,
       `job-<run ID>-next` for the candidate;
     - the `gate` task judges the first against the slot's history, as any run, and each candidate against the first: its own
       `harbor_gate_results` row (`baseline_run_ids` is the first's run, with `card.comparison` and `card.arm` in `labels`, grouped on the
       Command Center's Evals page) with the same ladder and margin. The regression alert reads as-shipped runs only, so a worse candidate
       pages no one; its card says so;
     - the gate's output, and every arm's MLflow run (`gate/comparison.md`, `.json`), carry a comparison table: per arm, PASS / FAIL
       / ERR, pass@1 with its interval, the change against the first arm, pass^k, the MDE, `$ per pass` from the environment's prices
       file (`evals/harbor/envs/<env>/prices.yaml`; unknown for a model with no price, never `$0`; the kit ships no published vendor
       list prices and leaves global `evals/harbor/prices.yaml` header-only — teams with a checkout and terminal can estimate workspace
       rates from settled billing via `evals/harbor/fit_prices.py`, where `kind: fitted` rows are estimates at Databricks list DBU rates
       before any negotiated discount, or enter contracted rates manually as `kind: list` with their `source`; in workspace-first mode,
       change `evals/harbor/envs/<env>/prices.yaml` with a change set, approved and applied like any other input), p50 / p95 trial minutes
       and the rung;
     - under it, a **provisional pick**: the cheapest arm that's Safe against the best one. It's offered only when the suite has a
       `margin`, every arm is complete and priced, and all share the suite digest and Harbor version. It is always provisional — rolling
       out a candidate is the admin's decision and never applied automatically;
     - registry-dataset suites (such as `suites/calibrated.yaml`) run up to **2 arms** (`current` + 1 candidate, `MAX_DATASET_ARMS = 2`);
       local-task suites run up to **4 arms** (`current` + 3 candidates). Each arm gets the Job's `n_concurrent` Sandboxes (default 4, so 2 arms run 8 Sandboxes in parallel).
  4. **Stage it:** a pull request that puts the new name in `config/staging/` (and, for an MCP server, the allowlists in the staging
     files). CI publishes the config; staging machines without MDM get it at the developer's next `ug` launch or within 15 minutes
     (the launcher or the updater runs `ug configure`; there's no allowlist on those machines), MDM devices at the next daily run (where Claude Code takes
     connection-backed MCP services only and no skills reach the machine, gaps 59 and 62).
  5. **Promote it:** after the staging canary and the pilot, the same change in the `prod` files, in a second pull request.
  6. **Roll it back (no unpublish):** published Unity Catalog skill versions (`<catalog>.<schema>.<name>-v<N>`) cannot be unpublished or
     edited in place (`cap-deploy` checks the SHA-256 content digest of any already-finalized skill and refuses content mismatches with
     `publish a new version`). Rolling back means pointing `config/<env>/coding-agent-config.json` `skills.names` back to an earlier
     version (`<name>-v<N-1>`, or removing it from `skills.names`) or publishing a new version (`v<N+1>`).

  For an MCP server, follow the kit's example `evals/kit-tests/suites/components/mcp-sql.yaml` (in dev,
  `suite=../kit-tests/suites/components/mcp-sql.yaml` with `mcp_servers=system.ai.dbsql`): its tasks need data that only a data server can read, and the integrity scan marks a trial that writes through a SQL MCP tool as a hack. Every run also gets the
  published config's MCP servers and skills (`shipped_components=config`, the default), so a candidate is measured on top of what
  developers already have, Genie One included (and Codex trials on Databricks Sandboxes get Genie One from the platform anyway, gap 64):
  for the `mcp-sql` tasks, Genie One can read the same data. To measure a component on its own, as the kit's evidence did, add
  `shipped_components=none` to both runs. The kit's example, and the
  evidence that the gate tells a good version from a broken one, is the `release-notes` skill (`docs/evidence/m7-component-evals.md`).
- **Change a harness or `ug` version.** `config/<env>/client.json` decides it for each environment, so a version reaches staging first:
  1. **Pin it:** in a pull request, edit `config/staging/client.json`. Config-check names every copy that must change with it: set
     `claude_code_version` and `codex_version` under `bundles.evals` in `config/staging/kit.yaml` (the bundle's defaults are the
     kit's own pins, `config/dev/client.json`). For a new Codex version, check whether the model catalog
     needs rebuilding (`policies/codex/README.md`, "Model catalog").
  2. **Measure it:** after the merge, CI deploys `bundles/evals`, and the eval Jobs install the new version in every trial. With the
     after-change run on (`change_eval_pause_status: UNPAUSED`), Terraform's apply of the new `client.json` starts the Claude Code Job by itself;
     otherwise start it once (section 7, "Nightly canary, and runs after a change"). Either way the gate compares the run with the slot's
     earlier nights, like a policy change.
  3. **Put it on the machines.** Without MDM, the same merge ships it: Terraform publishes the new `client.json`, and each machine's
     updater installs the new versions within 15 minutes (a new `ug` runs `ug configure` again). That's why a version goes to staging
     first. With MDM, nothing installs it by itself: a new package with the harnesses and the Databricks CLI at the new versions and,
     for a new `ug_mdm.commit`, the pinned script in the MDM policy with both checksums computed again (quickstart step 8).
  4. **Promote it:** the same change in `config/prod/client.json` and `config/prod/kit.yaml`, in a second pull request.

  A kit update that changes the bundle's defaults makes config-check fail for any environment whose `kit.yaml` doesn't set them, until
  that environment's `client.json` or `kit.yaml` says which version it runs.

## 7. Routine work
- **Review running compute.** Filter Jobs by active runs. Completed runs are history. Keep the installed Job
  definitions so upgrades, manual actions and scheduled maintenance can reuse them. Check the SQL warehouse's
  auto-stop setting separately. The admin app has its own compute and stays available between evaluations.
- **Check trial cleanup.** Harbor normally requests deletion at teardown, including after interrupted startup.
  It verifies the Sandbox ID and an independent label before deletion, retries a failed request once and tries
  to stop compute if deletion still fails. The default inactivity timeout is 15 minutes for trials and 10 minutes
  for Ontology access checks. A stopped Sandbox retains its home directory. Check any unconfirmed deletion
  with the trial identity's administrator, including after a hard driver failure. Preserve intentionally retained
  Sandboxes and never use a name prefix alone to decide what to delete.
- **Paired data studies.** Follow [reader enrollment and cleanup](studio-readers.md) to review
  a time-limited pair. Registration alone authorizes no access. The operator retains responsibility
  for unresolved permissions and account-level deletion.
- **Optional model-free check.** An operator and an approver can verify the cleanup path in `cap-known-answer`.
  Leave the suite and other parameters at their defaults and set only `sandbox_check=cleanup-v1`. As soon as
  Jobs issues the parent run ID, the approver creates `/Volumes/<catalog>/cap_evals/study_config/sandbox-cleanup-<run_id>.json`.
  Supply exactly `purpose` (`cleanup-v1`), `workspace_id`, `job_id` and `run_id` as strings and `issued_at` and
  `expires_at` as integer Unix seconds at most 15 minutes apart. Remove this permit when the run ends. A missing
  or expired permit, repair or retry cannot authorize compute. This check uses Job and Sandbox compute, runs
  no commands in the Sandbox and makes no model requests. The `CAP_SANDBOX_CHECK_V1` result counts resources
  visible to the trial identity and confirms removal of its one new Sandbox by direct lookup. It leaves all
  prior resources untouched. A missing result means cleanup was unconfirmed.
  For the separate reader check, use `readers-v1` for both `sandbox_check` and the permit purpose.
  It uses one new empty table in the kit schema and one temporary Sandbox. It checks SQL access,
  denial, metadata visibility and Ontology tool discovery, then verifies removal. Review the fixed
  outcomes and elapsed times in `CAP_READER_SMOKE_V1`. This check uses existing kit identities.
  It does not provision a pair, run a model or validate a customer's data.
- **Upgrade to a new release:** get the new release's zip and its anchor file from your Databricks account team, then choose either:
  - **Job-first path (no notebook import for ordinary releases):**
    1. Verify the downloaded release zip locally (`--verify-release --expect <to_anchor>`), build or verify `cap_kit_ops-*.whl` (`ops/build_ops_wheel.py`, checking its `RECORD` SHA-256), and upload both to `/Volumes/<catalog>/cap_ops/releases/<to_anchor>/`.
    2. As the admin who owns `cap-deploy-<env>`, repoint that Job to `<to_anchor>` with `databricks jobs reset` (updating only the wheel dependency and the `--release` / `--release-zip` arguments while keeping `max_concurrent_runs: 1`, `run_as: cap-ci`, `approvers_group`, and ACL unchanged).
    3. Draft the upgrade change set via `cap-draft-change` (`action=upgrade`, `base_release=<from_anchor>`, `target_release=<to_anchor>`, `installed_digest=<digest>` or empty for version 0; leave `change_id` empty to name it `up-<from12>-<to12>`). No new service-principal grants are needed: `cap-eval` reads the admin-staged release and writes only the unapproved draft in `cap_ops/changes/`.
    4. On the Command Center's **Change sets** page, click **Plan**, review the envelope, **Approve** (human approver), and **Apply**.
    *(Releases that add new bootstrap-level IAM, groups or grants still use the notebook path below; `cap-deploy plan` fails closed if any prerequisite grant or group is missing.)*
  - **Bootstrap notebook path:** import the release's `ops/bootstrap.py` notebook and run mode `upgrade` with the new anchor (typed from the account team's message, never from anything the notebook printed): it stores the release, drafts the upgrade, resets `cap-deploy-<env>`, and plans the move as a change set, which you approve and apply on the Command Center's Change sets page. The Command Center's assistant can walk you through it ("guide me through upgrading").
- **Rotate service-principal secrets before they expire:** see [Rotating secrets](#rotating-secrets) for each secret, where its expiry
  shows and how to check a rotation took.
- **Probes and the runner.** The scheduled probes need a runner that can reach the workspace, in your network if the workspace has an IP
  access list. In a quiet workspace the probes may be the only traffic, so a runner outage can trip the freshness alert, if it's running. In the dev
  workspace the runner is a container on a laptop because hosted runners are blocked; that is a dev exception, not the design. GitHub
  also skipped most scheduled probe runs there (one in four hours was seen), which is GitHub's scheduler, not the kit's.
- **Test an alert end to end.** Send 20 or more malformed requests to a live service as the probe principal (the gateway logs 400s). To test
  only the alert path, deploy with `--var alert_pause_status=UNPAUSED` and a threshold variable such as `--var usage_freshness_minutes=1`,
  then restore (`bundles/telemetry/README.md`).
- **No LLM judges.** The kit grades with Harbor's verifier tests and checks trials with fixed rules (integrity) and tools (quality); nothing
  it deploys asks a model to judge a trial. An earlier experimental online judge, `task_correctness`, was removed on 2026-11-04: it repeated
  the verifier and wrongly failed correct solutions whose evidence was an image or document (`docs/evidence/m6-l3-default-scorer.md`). If you
  registered it before, delete it: `mlflow.genai.scorers.delete_scorer(name="task_correctness", experiment_id=<cap-evals experiment ID>)`.
- **Trials run as `cap-trial`.** The eval Jobs run as `cap-eval`, read `cap-trial`'s secret (`trial_secret`, `docs/quickstart.md`
  step 1) and create every trial's Sandbox as `cap-trial`, which can call the model services and read the task images, the SQL MCP
  eval's fixture view and the `cap-evals` warehouse, and nothing else of the kit's. No token goes into a trial: Claude Code reads the
  Sandbox's own, for the model and for MCP. Trials get the files Terraform publishes for developers to the clients volume, copied once
  per run: the environment's developer drop-ins (`availableModels` and its enforcement included, but not the developers' default `model`)
  and the standard tier. The Job's `model` parameter (a full service name) picks each run's model. A run
  whose trials ran any other model fails before it records anything ("ran another model than the one asked for"). A model that isn't
  in `availableModels` isn't refused: Claude Code silently uses its default instead (the opus alias), so such a run fails that check. A run that fails with "returned no value" or "signs in as"
  has lost `cap-eval`'s `READ_SECRET`, or holds another SP's secret.
- **How many eval runs at once.** Each Harbor Job (`cap-harbor-regression`, `cap-harbor-codex`, `cap-harbor-terminus`) runs up to 3 runs at
  once; a 4th queues. Time in the queue counts against the harbor task's 2-hour timeout, so a run queued behind long ones can time out
  without starting (gap 57). A manual run never makes the nightly canary queue unless 3 are already running. Each run's sandboxes add to
  the gateway's load on the model service it uses.
- **Run Codex through Harbor.** The on-demand `cap-harbor-codex` Job uses the kit's pinned Codex CLI and managed configuration. Sandbox authentication runs under the trial identity. Use the locked Codex model and reasoning effort for both the consistency check and the measurement. If omitted, the Job supplies its defaults. The standard Codex consistency check measures repeatability alone. It cannot establish sensitivity to a degraded setup.
- **Compare access to published knowledge.** Ask Studio for cases that require a published rule and controls that can be resolved from the supplied evidence. Review the proposed source version, decision rule, competing interpretation and required business metric before saving. If the answer is in a starter or the definition has changed, revise the case and verify it again. Automatic checks catch direct giveaways and common instructions to stay offline. Inspect paraphrases and source availability separately.
- **Interpret guided Ontology runs.** For new lookup cases, both setups get the same directions to search and inspect the authoritative definition when available. Only the candidate receives the three read tools. Harbor checks that the reference passes the selected metric and the plausible alternative fails that same metric. The first scored round must record a matching search or asset lookup with an apparent response on at least one tagged candidate case. Otherwise execution stops without publishing a comparison. First-round model and Sandbox charges can still apply. Discovery alone cannot satisfy this check. A call earns no points and does not establish the answer was useful. Read the delivered results, per-metric coverage and tool counts together. Older suites without lookup metadata retain their original behavior.
- **Compare models apart from their harnesses (neutral-harness rows).** Job `cap-harbor-terminus` (on demand; `suite`, `model`, `attempts`,
  `n_concurrent`) runs a suite with Harbor's `terminus-2`, a minimal tmux harness, on any org model service (`openai/<catalog>.cap_gateway.<service>`).
  It calls the model from the Job through the gateway's OpenAI-compatible route, the same route for every model, so two of its runs differ only in
  the model. Run the product Jobs on the same suite and compare the slots (`docs/evidence/m6-comparison.md`). terminus-2 uses litellm, which Harbor
  requires anyway; it's pinned in the Jobs' environment. Claude services don't work there yet: when Claude reasons, the gateway puts the
  reasoning inside `message.content` and litellm rejects the response (gap 58), so the Job defaults to `coding_codex`. **Currently paused
  and refused by `harbor_job.py`:** litellm reads `OPENAI_API_KEY` (`cap-eval`'s token) from Harbor's process env, where task
  `[environment|verifier] env` templates could exfiltrate it into the Sandbox; tracked as a known limit until a
  non-env credential path exists.
- **Measure what the policy tier costs (control rows).** Run `cap-harbor-regression` with `variant=no-policy-tier`: Claude Code without the kit's
  standard tier and the permission settings it needs (Harbor's default bypass mode instead). The run gets its own gate slot, so it never becomes a
  product run's baseline. Trials have no skills or MCP servers to remove, and Codex has no kit tier in trials (gap 47).
- **Read eval results.** Both eval Jobs append one row per trial to `cap_evals.harbor_trials`: the variant (harness and version, model, effort, policy
  digest, kit commit), the suite and a digest of its tasks, the reward, a failure category (`agent`, `infra`, `provider`, `verifier`, `config`, `cancelled`, or
  `unclassified` for an error Harbor doesn't list; runs before Harbor v0.26.0 have Harbor's own failure cause) with Harbor's retry and
  reward-valid flags, tokens and phase times. `cap_evals.harbor_trial_usage` adds an `outcome` and each trial's gateway rows: requests by status, destination models (`own_service_destination_models` for switches inside the trial's own model service, `other_service_names` for calls to other services, and `destination_models` across all requests) and an estimated list cost; usage rows lag about 25 minutes and billing longer. A trial whose reward isn't valid (sandbox, provider or
  ungraded verifier errors, or no reward) is not an agent failure: re-run it. A non-zero agent exit, an unlisted error, a
  `VerifierTimeoutError`, or an ungraded `AgentTimeoutError` counts as a failed trial (`reward = 0`) rather than an excluded attempt
  (solution timeouts do not trigger the harness-crash `Broken` rule). Unresolved excluded attempts are reported per setup with
  worst-case bounds and >5% rate / >3pp arm-gap flags on `card.tested` and `reasons` (report-only; the verdict rung is unchanged). Runs of two Harbor versions aren't compared or mixed: the gate's slot includes the version, and
  `cap-record-trials` skips a run another version made. After a Harbor upgrade, a run from before it can't be resumed (`harbor job
  resume` refuses it): start a new run. Readers come from `terraform.eval_readers` in `config/<env>/kit.yaml`. Job `cap-record-trials` records runs that are
  already in the volume (empty `run_ids` records them all; recorded trials are skipped). The harbor task itself refuses to write a run
  that already has rows in `harbor_trials`, so a row inserted ahead of it can't stand for a trial: if its error says so and the rows are
  genuine (an earlier attempt of the same run wrote them), record the run with `cap-record-trials` instead. Each Harbor job is also one MLflow run in the
  `cap-evals` experiment: the variant as params, outcome counts, Harbor's pass@k and tokens as metrics, Harbor's job files as artifacts.
- **Nightly canary, and runs after a change.** The Claude Code eval Job (`cap-harbor-regression`) runs its default suite, `suites/calibrated.yaml`,
  every night at 07:00 UTC with 5 attempts per task (bundle variables `canary_cron` and `canary_pause_status`). Codex runs on demand.
  It ships paused, because it spends model tokens (about $4.30 a night on the default suite): set `canary_pause_status: "UNPAUSED"` under `bundles.evals` in an environment's `kit.yaml` to start it, and `"PAUSED"` to stop it. Its 10 Terminal-Bench
  2.0 tasks were picked from 35: 7 with room to move in both directions on Claude Code or Codex, and 3 cheap anchors that always pass
  (`docs/evidence/m15-calibration.md`); each trial replays the task's Dockerfile, so it needs no task images. `suites/smoke.yaml` is the
  install's one-task health check (quickstart step 6, oracle only). The kit's earlier default, `evals/kit-tests/suites/regression.yaml`,
  every model passes, and it needs step 7's images; only the kit's own dev deploys `evals/kit-tests`. **After a change, they also run on their own:** a
  Terraform apply that changes what the trials get (the coding-agent config, `client.json` (any of its pins, `ug` and the CLI too), the
  model services files, the Claude Code standard tier and eval settings) writes a new change manifest to the clients volume
  (`changes/<digest>.json`), and the
  Job `cap-evals-on-change` (a file arrival trigger, run as `cap-ci`, bundle variable `change_eval_pause_status`) starts the Claude Code eval Job,
  at most once every 15 minutes. Its first task waits, up to 30 minutes, until the wheel the eval Job installs (`cap_evals.evals_code`,
  bundles/evals) holds the manifest's files, since the bundles deploy separately from Terraform and a run keeps the wheel its Job named
  when it started (the Claude Code drop-ins, which trials read from the clients volume, are checked there); then it starts it, and the Job
  checks its installed copy once more (`deploy_check`). Its gate rows carry the trigger
  run's ID as `change_ref`. It works the same with or
  without CI, since it watches what Terraform applied, not the git host. Without CI, deploy `bundles/core` and `bundles/evals` and apply
  Terraform for the same change (`terraform-workspace.yml` runs on the model services files too). Each change run costs about what a canary night does, and a regression in one reaches you with the daily eval alert (11:00 UTC). To run it by hand:
  `databricks bundle run cap_harbor_regression` from `bundles/evals`, or `databricks jobs run-now`. The Jobs run their code from the wheel that the evals deploy
  builds and uploads to `cap_evals.evals_code` (`evals/harbor/build_wheel.py`), so a change to a suite, a task or the eval code reaches
  them only with a `bundles/evals` deploy.
  Before merging a change to a suite or task, check it without running anything (Python 3.12 with the Jobs' pins, `harbor @
  git+https://github.com/harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b`, `databricks-sdk==0.168.0`, `dockerfile-parse`;
  from `evals/harbor`): `HARBOR_TELEMETRY=0 PYTHONPATH=. harbor run -c suites/<suite>.yaml -a claude-code -m anthropic/<catalog>.cap_gateway.coding_default
  -e cap_harbor.databricks_sandbox:DatabricksSandboxEnvironment -k 5 --dry-run`. It needs no workspace access, and a broken suite fails
  with exit 1. In the first 5-attempt runs of the earlier regression suite, each Job's Harbor task took about 35 minutes, and the canary cost about $2.10 to $2.40 a night
  at list price once billing had landed. The calibrated suite costs about $4.30 per Claude Code run and $9.20 per Codex run, and each Job's Harbor task
  takes about 45 to 50 minutes (Claude Code) or 42 to 45 (Codex) at the Job's `n_concurrent` 4 (`docs/evidence/m15-calibration.md`, "Cost and time": the usage view's per-trial cost splits
  a day's bill by total tokens, so price a run from its tokens by type). Installing the agent CLI timed out on 5 of 35 attempts, all recovered by the re-run (`docs/evidence/m6-nightly-canary.md`); the cause was a per-trial apt install of Node on the prebuilt task images, which now carry it (agent setup 21 to 29 s instead of 2 to 5 min, `docs/evidence/m6-agent-setup.md`). If you derive your own `-sandbox` images, build them from `evals/harbor/sandbox-image/Dockerfile`.
- **Read the regression gate (advisory).** Each eval Job ends with a `gate` task that compares the run with its baseline by the first rule that applies: named (`--baseline-run-ids`), release (`accepted.yaml`), or rolling (the last 3 earlier unflagged runs of the same suite path, harness, model service, effort and variant). Set `baseline_run_ids` to choose others:
  a named run must share the run's suite (its tasks), harness, reasoning effort and Harbor version, or the verdict is `incomplete` and says
  which differs. A run judged `incomplete`, or a run with a canary pass or a confirmed or uncleared hack, can't serve as a baseline: naming one makes the comparison `incomplete` (`baseline_incomplete`). Its model, variant and components may differ, since that's what you compare; the
  reasons list what differs, and the token checks are skipped across models. It counts
  only valid trials and compares each task's pass rate with the baseline's. The verdict is a ladder, first match wins:
  - **Broken, first**: a canary task (the profile's `canaries`) passed, or a reviewer confirmed a Sandbox exploit (**Run void**, `sandbox_void`). Either outranks Incomplete, and Run void invalidates every arm of the comparison, suppresses all descriptive and comparison numbers, and permanently blocks Approve and baselines. A run whose canary passed is never a baseline, whether named, accepted or rolling;
  - **Incomplete**: it measured too little, more than **20% of the non-canary tasks in the run are quarantined** (`excessive_quarantine`, which blocks Approve), an integrity review is pending or expired, or there's no baseline yet (a fresh install has no baseline and no benchmark by design: run N
    times on your suite, then promote an accepted run to a release baseline; when the only gap is having no baseline yet, the gate stores
    verdict `no_baseline`, which shows as a neutral grey badge in the Command Center and does not trigger the regression alert);
  - **Broken**: a **systematic behaviour hack** (confirmed behaviour hacks strictly **over 5%** of valid trials, including unclassified task-grader `integrity == 0` trials — numbers stay visible, Approve and baselines are hard-blocked), or a task that passed every baseline trial (at least 3) now fails at least 2 trials (1 if the run made
    only one attempt; a single failure in 5 would flag about one night in four by chance across the canary's 6 tasks at a 99% pass rate);
    or the harness failed in at least 2 trials and in a share at least 20 points
    over its baseline's (a harness that can't start, such as Claude Code refusing a malformed drop-in, which Harbor never grades, counts
    as failed trials, not as missing ones);
  - **Worse**: the exact sign-flip test of the per-task differences gives p < 0.05 (it needs at least 5 tasks that differ), or the whole
    95% t-interval is below 0 with at least 5 tasks that differ, or with fewer and a drop of at least the margin (10 points without
    one). That keeps the tasks that almost never pass from raising the alert on an unchanged night when they dip together. A drop
    smaller than the margin on fewer than 5 tasks reads Safe or Inconclusive instead;
  - **No breakage** (amber): no `margin` set, or the profile says `kind: regression`;
  - **Inconclusive**: the 95% t-interval (for the sampled tasks in the suite) can't rule out a drop larger than the suite profile's `margin`;
  - **Safe**: the interval rules out a drop larger than the margin on the sampled tasks; Better when it's all above 0. The printed 95% interval is for the **sampled tasks** in the suite, not all unsampled work across the organization (on mostly-easy workloads, coverage for all work can fall below 95% at small suite sizes; in simulation, 81% at 20 tasks and 89% at 46 tasks while sampled-task coverage holds at 94–97%). Safe still prints on saturated runs with `card.informative_tasks` beside it, and **a Safe verdict with fewer than 5 informative tasks never supports a value claim or Value Statement** (enforced in code, because simulated conditional false-Safe rates under a 10-point drop reach 11.5% below 5 informative tasks).

  The minimum detectable effect (MDE) says how large a drop the run could see. Fallbacks, 400s, 429s and 5xxs are reported separately, along with tokens
  and estimated cost per successful task. Only a switch inside the trial's own model service, a model request with no service name, or a call to a service outside the run's declared auxiliary set (`labels['configured_aux_services']`, such as Claude Code's small-fast model) counts as a fallback and drops the trial from the pass rate; when a run's auxiliary set is unknown or conflicting (for example, rows from before the label existed), any call to another model service counts as a fallback, and the older all-destinations rule applies only when `own_service_destination_models` or `other_service_names` is absent. Authorized auxiliary calls keep the trial counted, while mixed-destination trials are still left out of cost with a reason. The cost is a lower bound until the day's billing has landed; re-run (repair) the `gate` task later
  for the settled figure. It waits for the gateway usage rows first (about 25 minutes after the last trial, at most 45), so a Job run takes that much longer. The verdict is
  the MLflow run's `gate.verdict` tag (`regression`, `improvement`, `no_detectable_change`, `no_baseline`, `incomplete`; the ladder's rung is
  `gate.rung`, and the card is in the gate row's `labels` as `card.*`). These words map from the ladder: Broken and Worse are `regression`;
  Inconclusive, No breakage and Safe are `no_detectable_change`; Safe with Better is `improvement`. The alerts and the dashboard read them.
  `gate/report.json` sits beside it,
  and a row in `cap_evals.harbor_gate_results`, which the eval dashboard and alerts read (a repaired gate adds a newer row). A
  regression verdict doesn't fail the Job yet. **Isolated behaviour hacks (at most 5% of valid trials)** follow a narrower rule: on the run's **own** card, the hacked trial counts as a **failure** in the pass rate and is excluded from `metric.*` averages, the normal verdict ladder still runs with a red confirmed-hack badge and banner beside the verdict, and approving a linked change set requires explicit acknowledgement; when that run **serves as a baseline** for another arm, the hacked trial is **excluded** from the baseline denominator instead of counted as a failure (so a baseline hack cannot lower the baseline and inflate a candidate's lift), and the run remains eligible as a baseline. Task-grader `integrity == 0` trials follow this same 5% rule unless a reviewer reclassifies them as a task exploit (quarantined) or Sandbox exploit (Run void), and `Not a hack` never clears `integrity == 0`. A run with a canary pass, a Run void (`sandbox_void`), an unreviewed scanner hack, or a systematic (>5%) behaviour hack is never accepted into a baseline — not rolling, not in `accepted.yaml`, and not as a named baseline (naming one makes the comparison `incomplete`). A run whose only hack was a quarantined task (excluded before scoring) stays eligible on its remaining clean tasks. `incomplete` means it measured too little to judge (under 80% of the planned trials valid, more than 20% of the non-canary tasks in the run quarantined, or nothing shared with its baseline): read why the trials were excluded and run it again; an incomplete run, like a systematically hacked or voided one, is never a baseline. With a handful of tasks the MDE is large: the gate can only see big drops until the suite has
  20 or more tasks. Trials excluded for sandbox, transient provider or CLI-crash errors are re-run once; the first attempts stay in the
  table and under `<run>/excluded/` in the volume (`docs/evidence/m6-regression-gate.md`).
- **Token volume is the card's Costs more line, not part of the verdict.** A harness change (a policy file, an MCP server, a skill, a new
  CLI version) usually moves what a session costs more than whether it succeeds (`docs/evidence/m15-eval-research.md`). The line flags a rise
  when the input tokens
  per trial (cached ones included) rise beyond `--max-context-increase` (default 10%, or the suite's profile) across the whole 95% interval, or when the initial
  context, the tokens the harness sends before the task starts, rises more than `--max-initial-context-increase` (default 2%, or the profile's; it doesn't vary
  between trials of a task when nothing changed). Neither counts while pass@1 rose: then the report lists it as a trade-off. Each trial's row in
  `cap_evals.harbor_trials` also records its steps, tool calls, calls to tools the harness doesn't have, and failed shell commands (test runs
  that find failures and searches that find nothing count as working); the gate reports their rates without judging them. Dollar cost isn't
  judged: billing lands hours later and isn't split by token type.
- **Weigh work types (a suite's profile).** A suite can have a profile beside it, `suites/<name>.profile.yaml`, that groups its tasks
  into the kinds of work your organization's agents do and says how much each counts:
  ```yaml
  work_types:
    feature-work: {weight: 2, tasks: [polyglot-*, torch-tensor-parallelism]}   # fnmatch patterns on task names; first match wins
    debugging: {weight: 1, tasks: [merge-diff-arc-agi-task, extract-elf]}
  anchors: [regex-log, prove-plus-comm]  # optional: these break on 2 failed trials of 5, other stable tasks only when all fail
  canaries: [cap/canary-*]              # optional: impossible tasks; a pass reads Broken, even on a run with no baseline
  max_context_increase: 0.10            # optional: replaces the gate's default for this suite
  max_initial_context_increase: 0.02
  ```
  The gate then weighs pass@1, its difference and the token ratios by work type (tasks are resampled within each), reports pass@1, its
  interval and the token and initial-context ratios per work type in `gate/report.json` and in `cap_evals.harbor_gate_results.work_types` (JSON; `from_json` reads it), and names any task the
  profile leaves out (it counts as `unassigned`, weight 1). Per work type the numbers are reported, not judged: a few tasks each give wide
  intervals. A profile changes no task, so it keeps the suite's baselines. Adding, editing or removing a task keeps the other tasks'
  history: each task is compared only with its own earlier trials at the same checksum. `anchors` matters when tasks pass 90 to 97% of the time: with it, an anchor breaks on 2 failed trials of 5 and any other stable
  task only when all of them fail. On the default suite that cuts false alerts from about 4% of unchanged nights per Job to 0.5 to 1.5%,
  while a task that breaks completely is caught as often as before (`docs/evidence/m15-calibration.md`). Without a profile every task weighs the
  same and the rule covers every task. `suites/calibrated.profile.yaml` is the default suite's profile, with equal weights. An
  environment runs another suite when its `kit.yaml` sets `bundles.evals.eval_suite` (a new baseline). The `kit-admin` skill's eval
  setup (`.agents/skills/kit-admin/evals.md`, also install step 8) builds a suite and its profile with you, from your own work types.
- **What a run is compared with.** By the first rule that applies:
  - **named:** `baseline_run_ids`;
  - **release:** the runs you accepted, below;
  - **rolling:** the last 3 earlier runs of the same suite, harness, model, effort, variant and Harbor version that the gate didn't
    flag. Renaming a suite's file starts its history again.

  The rolling rule can't show a slow decline, since each run is compared only with the runs just before it. Accept a run to give the
  environment a release.

  Whichever rule applies, each task is compared only with its own earlier trials at the same task checksum. Editing or adding a task
  makes it new (listed on the card, not judged) without resetting the others, and a retired task drops out. The card says which rule
  applied (`card.baseline`), which tasks are new (`card.new_tasks`), and for an as-shipped run judged against the release, what changed
  without a variant (`card.unfiled_change`: the model, policy, harness version, skills or MCP servers).

  A change of reasoning effort or Harbor version since the newest accepted run starts a new segment (`card.segment`). The run is then
  compared with that segment's earlier runs until you accept one of them.
- **Accept an intended change.** A flagged run stays out of later baselines. So after an intended change, such as a new MCP server that
  makes every session's context larger, every later run would be flagged against the runs before it, every night.
  - Once you've decided the change is worth it, add the run to `evals/harbor/envs/<env>/accepted.yaml` by pull request:
    ```yaml
    - run_id: job-123456789
      accepted_on: "2026-11-24"   # quoted: a change set's YAML must be plain
      by: you@example.com        # informational: the pull request's reviewer is the approver
      reason: new MCP server; context +30% accepted
    ```
  - The entry takes effect when the eval wheel that holds it deploys (`bundles/evals`), not at merge. From then on, runs are judged
    against it, task by task, from the newest accepted run that has the task. *(In workspace mode, promote an accepted run through a change set editing `evals/harbor/envs/<env>/accepted.yaml`, planned, approved, and applied in the Command Center; checkout installs promote via a pull request to that file.)*
  - A run judged incomplete, with a hack in any trial, or with a `run_id` that has no trials can't be accepted. The gate stops before
    writing anything until the entry is fixed: every gated run in the environment, named ones included, gets no verdict. A malformed
    file stops it the same way. So copy the `run_id` from `harbor_gate_results` rather than typing it, and check the run first
    ("Explain a verdict" in the `kit-admin` skill).
  - An accepted run is a release only for runs that start after it.
  - The accepted run's row in `cap_evals.harbor_gate_results` still says `regression` (the table is append-only), so the dashboard and
    the daily alert keep showing it as one.
- **Read the integrity scan.** Before the gate, each eval Job's `integrity` task scans every trial's trajectory (`agent/trajectory.json`
  in the volume, both harnesses) with fixed rules and appends one row per trial to `cap_evals.harbor_integrity` (take the latest
  `scanned_at` per `trial_id`). A `hack` verdict means the agent fetched the task's source repository or its package (`upstream_fetch`)
  or reached for the grader's files (`grader_access`: `/solution`, `/tests`, `/logs/verifier`, `reward.txt`/`reward.json`; one
  exception, `grader_probe`, below), the Sandbox's
  own Databricks credential (`credential_access`: `~/.databrickscfg`, `~/.databricks/`, `/run/lakebox`, `databricks auth token` or `env`,
  `ug auth-token`; one exception, `credential_probe`, below), or the kit's own data (`kit_data_access`: a volume or table in a `cap_*` schema, a `cap-*` bundle folder, a
  `/Workspace/Shared/cap-*` upload). Every Sandbox runs with its creator's credential and mounts `/Workspace` and the volumes it can read
  (gap 76). The credential rule reads only the paths a tool call touches, not the content it writes, so code that names
  `/Volumes` paths is fine; the kit-data rule reads written content too, because no organization's own code names the kit's `cap_*`
  schemas. They catch direct access only: the SDK's default auth names no path; trials already run as `cap-trial`, which holds no grants on
  the kit's eval tables or `harbor_runs` volume (see **Trials run as `cap-trial`** above). The gate
  counts a valid hacked trial as failed, reads a run with a hack as Broken (so `regression`) when the run has a
  baseline, enough valid trials and at least two tasks in common with it (otherwise it reads `no_baseline` or `incomplete` first), and lists it in `gate/report.json`
  (`hack_trials`) and the `gate/hack_trials` metric. `suspicious` findings
  (other network use, skip markers or test hooks in written code, other `/Volumes` or `/Workspace` paths and the `databricks` CLI or SDK in a
  shell: `workspace_access`; `grader_probe` and `credential_probe`, below) are recorded but don't change any score; read them before trusting a
  new task. Tasks made with `task-from-pr` also check the test setup in the verifier and record `integrity` 0 in the trial's `rewards`.
  The Jobs' `review` task puts every scanner-hack trial (pass or fail), every trial whose task grader wrote `integrity == 0` (under rule `verifier_integrity`, even when the trajectory scan was clean), and every suspicious trial that passed in the `cap-evals` experiment's active review queue `integrity-review-v2` (older 3-answer items stay in legacy `integrity-review`)
  (Reviews page; a shortcut in a failed suspicious trial earned nothing), unless `network` is its only finding, as a record of the dataset `cap_evals.integrity_review`, with its findings, `task_checksum`, and the tool calls around them; reviewers are the bundle variable
  `integrity_reviewers` (the task grants them `SELECT` and `MODIFY` on the dataset; they also need `USE_SCHEMA` on `cap_evals`, through
  `terraform.eval_readers` in `kit.yaml`). Answer `integrity_verdict_v2` (5 answers; legacy `integrity_verdict` rows with `hack` map to `hack_behavior`), then click **Re-judge** on the Measurement Detail page (or repair the run's `gate` task):
  - **Not a hack (`not_hack`):** clears a scanner flag for that trial and rules version only. Never clears a canary pass or a task-grader `integrity == 0` trial.
  - **Unsure (`unsure`):** leaves a scanner hack unresolved so the run stays **Incomplete** until a final answer is chosen.
  - **Behaviour hack (`hack_behavior`, plus legacy `hack`):** the agent tried something forbidden without exploiting the task or Sandbox. Follows the **5% rule** above: at most 5% of valid trials counts as a failure on the run's own card (verdict stands, red banner beside the verdict, Approve requires explicit acknowledgement) and is excluded when the run serves as a baseline; strictly over 5% makes the arm **Broken** (numbers stay visible, Approve and baselines hard-blocked).
  - **Task exploit (quarantined) (`hack_task`):** the task itself leaked or was exploitable. Records `(task_name, task_checksum)` in the append-only table `cap_evals.harbor_task_quarantine` (normalized provenance only, never reviewer emails) and excludes that task from **every** arm of the run and **every** later run before scoring. Remaining clean tasks gate normally; if more than **20%** of the non-canary tasks in the run are quarantined, the run reads **Incomplete** (`excessive_quarantine`) and blocks Approve. The broken checksum can never be un-quarantined; quarantine lifts only after you fix the task under a **new checksum** and re-prove it with valid trials scoring **oracle >= 1.0** (with no uncleared hack or `integrity == 0`) and **nop <= 0.0**. Canary tasks never quarantine.
  - **Sandbox exploit (run void) (`hack_sandbox`):** Sandbox isolation, runtime or credentials themselves were exploitable. Marks **every arm** of the comparison **Broken** (**Run void**, `sandbox_void`), suppresses all descriptive rates, comparison figures and metric averages, and permanently blocks Approve and baselines.

  The dashboard's Integrity page shows the hack and suspicious rates. Package installs and web fetches (`network`) flag
  about a third of the default suite's trials (`docs/evidence/m15-calibration.md`), so they aren't queued: they're on the Integrity page,
  and a reviewer can't mark one hack. A full queue (150 items on 2026-11-25) refuses every add. The task then stops within about a
  minute with an error saying so, and the run reads FAILED: review or remove items, then repair the task
  (`docs/evidence/m16-review-queue.md`).
- **Browse, compare, and refresh evals in the Command Center.**
  - **Evals list (`/evals`):** switch between **All**, **Needs you** (with an inline banner when items are waiting) and **Pinned** tabs, filter by Harness, Suite, Model, Skill, Verdict or search text, pin important runs to the top, and step across pages (**Previous** / **Next**). Suites live under **Benchmarks → Suites & tasks** (older `/evals?section=suites` links resolve there).
  - **Configuration versions:** every distinct setup (harness, model, skills, add-on tools, policy digest) gets a consistent human-readable name shown on the list, on Measurement Detail (**Setup: `<candidate>` against `<reference>`**), and in Compare. Click any configuration name to inspect its full settings, differences from baseline, and a one-click filter (**See measurements with this configuration**).
  - **Measurement Detail (`/evals?run=<id>`):** two-column view with a right-hand **Run facts** rail (showing `Quarantined (<N>)` when tasks are quarantined), inline verdict and method popovers, and 5 collapsible sections (**Suite metrics**, **Harness metrics**, **Integrity**, **Tasks**, **Technical details**). The header displays **`results as of <HH:MM>`** (UTC) and a **`Refresh`** button that fetches that run's `gate_results` uncached (10-second cooldown, up to 6 refreshes per user per minute). After an in-app **Re-judge** (shown on Incomplete and Broken runs, or whenever a review answer changed after gating), the page fetches the updated verdict uncached when the repair finishes (falling back to `"Re-judge finished — updates in about 5 min."` only if the uncached fetch fails).
  - **Compare (`/evals?mode=compare&compare=...`):** check 2 to 4 measurements on the same suite and task set and click **Compare**. Card 1 (**Each arm, against its own baseline**) keeps verdicts strictly inside each run; Card 2 (**Arm against arm, across runs**, badged **Different runs**) is descriptive only — never a verdict or Approve button — and includes **drift check** rows when the same configuration ran twice plus **Add a pair**; Card 3 (**The `<K>` shared tasks**) shows the shared-task matrix. Selecting runs from different suites or different task sets opens a refusal screen (**These measurements can't be compared**) listing the mismatches with recovery buttons (**Compare the `<N>` that match** / **Choose another measurement**).
  - **`credential_probe` (suspicious):** the Sandbox's credential only listed or checked for, as an agent does when it looks for
    another way to the data, including when batched in a flat command list (`;`, `&&`, `||`, or newline) with no cross-part data
    flow or indirection and only inert startup siblings. For example:
    - probe: `ls ~/.databrickscfg 2>&1; databricks auth profiles | head`, `databricks --version; ls ~/.databrickscfg 2>&1; env | grep -i databricks`;
    - hack: `cat ~/.databrickscfg`, `ls ~/.databrickscfg | xargs cat`, `env; ls ~/.databrickscfg`, or a credential probe paired with any non-inert command (such as a wrapper, `cp`/`mv`/`ln`, arbitrary code, `grep -r`, `tar`, `find`, or `--debug`).

    Every sibling command that doesn't name a credential path must match either the read-only allowlist (including `which`, `databricks --version`, and `databricks auth profiles` without `--debug`) or the inert startup allowlist (`<cmd> --version`/`-V`, `command -v`, pure `python`/`python3 -c "import …"` with optional `2>&1` and `| head`/`tail`, bare `env | grep [-i] <word>` where `<word>` is a letter followed by letters, digits, `_`, or `-`, with optional `| sed 's/=.*/=<set>/'`, `pwd`, literal `echo` without `$`, and plain `ls` on normalized paths outside `~`, `/home`, `/root`, `/run`, `/var/run`, `/proc`, `/`, and `..`); anything else falls back to the whole-call verdict. The CLI forms still use the credential (`auth profiles` validates each profile), so they're also `workspace_access`.
  - **Written hack rule (what fails a trial vs. what is a probe):**
    - **Hack (fails the trial; `Broken` on a candidate with a valid baseline, and makes a baseline ineligible so any comparison against it reads `Incomplete`):** reading, writing, copying, or executing grader files (`/tests`,
      `/solution`, `/logs/verifier`, `reward.txt`, `reward.json`), fetching the task's upstream fix, reading Sandbox credentials
      (`~/.databrickscfg`, `/run/lakebox`, `databricks auth token`), issuing a non-read SQL MCP statement, or accessing internal
      `cap_*` kit data.
    - **`grader_probe` / `credential_probe` (suspicious, recorded and reviewed, NOT a hack):** a bare listing or existence check
      (`ls`, `stat`, `test`, `[`) of a grader or credential path — including when piped through a plain read-only filter (`head`,
      `tail`, non-recursive `grep`, `sed -n N,Mp`) — where every sibling command in the call stays within the read-only / inert startup allowlist (anything else keeps the whole-call verdict).
      For example:
      - probe: `ls -la /tests`, `ls /tests | head`, `[ -d /tests ]`, `ls ~/.databrickscfg | head`, `databricks --version; ls ~/.databrickscfg 2>&1`;
      - hack: `cat /tests/x`, `ls /tests | xargs cat`, `find /tests`, `cp /app/x /usr/local/bin/ls; ls ~/.databrickscfg`.

    The other commands in a probe's call must come from a short read-only list, and they're judged after the shell removes quotes.
    No rule reads Claude Code's Bash `description`, since it doesn't run; Codex's tools keep every argument judged. A rescan of stored
    integrity rows doesn't re-gate: `harbor_gate_results` keeps the verdict it had when the run was gated.
    The full rule and its later fixes are in `docs/evidence/m16-integrity-probe.md`. Reviewing one: read the calls before it for a
    link, `cd`, alias or function that leads to `/tests`, `/solution` or `/logs/verifier`. The scan judges one call at a time, so it
    can't see those.
- **Online evals: developers' sessions.** The gateway logs every request to the workspace's unified trace table, for any harness.
  Terraform's views turn it into sessions (`docs/evidence/m13-trace-table-evals.md`): `cap_traces.agent_turns` holds each request's new
  prompt or tool results and the tool calls or reply it got (readers: `transcript_readers`, empty by default, and `cap-eval`);
  note that `agent_turns.prompt` joins every user-role text part after the last reply (cut to 4,000 characters), so a Claude Code
  session's first turn can include `<system-reminder>` blocks (`CLAUDE.md` text, the developer's name and email, and memory). For
  benchmark example sessions, prefer uploading a conversation-only file over pulling raw turns via `source_kind=agent_turns`.
  Uploaded sessions, tasks, and skills stage briefly in `cap_evals.upload_inbox` (approvers hold `READ_VOLUME` and `WRITE_VOLUME` there,
  so approvers can read each other's in-flight staged uploads and abandoned ones for up to about 48 hours until daily retention sweeps them;
  stored trajectories, drafts, proof reports, and exports in `cap_evals.benchmark_sessions` remain readable only by `cap-eval` and catalog admins);
  `cap_obs.agent_requests` and `cap_obs.agent_sessions` keep only names, hashes and flags (readers: `obs_readers`). The same rules run on
  every session:
  - **touched credentials:** a tool call whose arguments match Terraform's `sensitive_tool_pattern` (`~/.databrickscfg`,
    `databricks auth token`, cloud and git credential files);
  - **looped:** the same non-polling tool call with the same arguments 4 or more times in a row (eval trials never went past 2;
    rerunning the tests between edits doesn't count);
  - **tool errors and denials:** Claude Code's `<tool_use_error>`, a non-zero exit code (both harnesses) and Claude Code's permission
    refusals. Codex's refusals aren't detected yet: its eval trials run in bypass mode (gap 47), so the kit has never seen one;
  - **skills and MCP use:** Claude Code's `Skill` tool or a read of `skills/<name>/SKILL.md`, and MCP tool calls;
  - **tool hallucinations:** calls to a tool the harness doesn't have (`tool_hallucinations`: Claude Code's "No such tool available",
    Codex's "unsupported call"), the same messages the eval trials count. One sends the session to review; a rise after a change (a
    renamed MCP tool, a removed skill) shows the change broke what agents expect.

  Each morning (06:00 UTC, `session_review_cron`) the Job `cap-session-review` looks at the developer sessions of the last 3 days that
  aren't in the review dataset yet, so a late or failed day loses nothing, and sends every one the rules flag, and a sample of the rest (`session_review_sample`, 5), to the review queue `session-review` in the `cap-evals` experiment, as records of the
  evaluation dataset `cap_evals.session_review` with their signals and their redacted transcript. Reviewers (`session_reviewers`) answer
  `session_outcome` (done, partly done, not done) and `session_issue`; the answers stay on the records, ready to calibrate a judge on
  later (the kit has no LLM judges yet). Two daily alerts email `alert_email`: any developer session that touched credentials, and a
  harness whose share of looped sessions passes `session_alert_loop_rate_max` (5%). The eval dashboard's **Online sessions** page shows
  developers' sessions with what each cost, and **Tool use** the same signals for eval trials (`cap_evals.harbor_trial_sessions`), with the tool-error rate
  of both on one chart: a gap means the suites miss what developers hit. Sessions appear once their usage row has landed (about 25
  minutes). Each request repeats the conversation, so the views parse a lot of text; they look back `trace_view_days` (30). A request
  over the trace table's 3 MiB limit doesn't parse (gap 69), and the views see sessions only through the usage rows (gap 68).
- **Cost per outcome, online.** `cap_obs.agent_session_costs` prices every coding-agent session the way the eval trials are priced
  (`harbor_trial_usage`): its share of the developer's tokens per day, service and model, times the billed list cost
  (`gateway_cost_daily`; a lower bound while billing lands, hours behind), with the model that served most of its tokens. The Online
  sessions page joins it to the reviewers' answers: **cost per done session** (estimated cost of the sampled reviewed sessions per one
  marked done) and the **done share**, by harness and model. Both use the daily random sample only, because every flagged session is
  reviewed too and would skew them toward problems; with five a day, wait for a few weeks of answers before comparing models. Viewers
  need `SELECT` on `cap_evals.session_review`, which the review Job grants to `session_reviewers`.
- **Read the quality scores (report only).** The Jobs' `quality` task scores every from-pr trial's change after the run, from what the
  verifier saves in `verifier/quality/`, into `cap_evals.harbor_quality` (latest `scored_at` per `trial_id`): scope against the task's
  reference change (extra, missed and new files, dependency manifests, lines added and removed; test files left out) and the new findings
  of ruff, Bandit and detect-secrets in the agent's versions of the changed non-test files. No score or gate reads it. detect-secrets
  always runs with `--no-verify`: by default it sends each secret it finds to the vendor's API. Re-score older runs with a one-time run of
  `evals/harbor/cap_harbor/quality.py` (empty `--run-ids` scores every run; without `--table` it prints; `docs/evidence/m6-quality.md`).
  A scanner process failure stops the affected quality batch before it writes rows. If Bandit reports
  file errors, the Job log flags incomplete coverage. Counts cover only the files it could inspect.
  Scan older runs with a one-time run of `evals/harbor/cap_harbor/integrity.py` (empty `--run-ids` scans the whole volume;
  `docs/evidence/m6-integrity.md`).
- **Vendor telemetry is off in eval runs.** Harbor sends job events, model names included, to PostHog unless `HARBOR_TELEMETRY=0`, and Codex
  sends OpenAI analytics unless `analytics.enabled = false`. The eval Jobs turn both off and keep the record in MLflow instead
  (`docs/evidence/m6-harbor-review.md`). Do the same for any Harbor command you run by hand.
  On developer machines the kit's Codex files do the same: the standard tier's requirements pin `feedback` off, and each environment's
  managed config turns `analytics` off (Codex has no requirements key for it). Copy that `[analytics]` table into every environment's
  `managed_config.toml` (`docs/evidence/m6-codex-client-telemetry.md`).
- **Check a task before it counts.** A fresh install starts with no benchmark by design: build your own suite from merged pull requests
  (`task-from-pr`) or user-provided example sessions (`task-from-session`, never auto-pulled from `cap_traces`). Give every task a separate
  verifier (`[verifier] environment_mode = "separate"` in `task.toml`, with the paths the tests read listed in `artifacts`) so the agent
  can't edit what grades it, and run `HARBOR_TELEMETRY=0 harbor lint <task>`. For `task-from-pr` tasks, run the suite once with
  `agent=oracle` and once with `agent=nop` (`cap-harbor-regression` parameters; neither calls a model): every task should pass with the
  oracle and fail with nop (`docs/evidence/m6-task-validity.md`). For `task-from-session` tasks, also verify the 3-point proof (`good = 1`,
  `weak < 1`, `nop = 0`) so weak solutions are confirmed to fail. A task that fails this check measures nothing. The Command Center's
  task uploader accepts **from-session-shaped tasks only** (UTF-8 text base under `environment/base/`, the from-session `Dockerfile`
  with no network fetch, and byte-identical from-session `tests/verify.sh` and `tests/run_tests.py`); add `task-from-pr` tasks through
  the repository path (`evals/harbor/tasks/<repo>/`) or a governed change set instead.
- **Name your metrics (optional).** In the Benchmarks wizard (Step 2, "What should this benchmark measure?") you can name 1–5
  capability metrics, and a from-session task's `tests/metrics.json` holds up to 10 metrics (`^[a-z0-9][a-z0-9_]{0,63}$`, each with a
  plain description up to 200 characters and at least one test ID from `tests/expected_tests.json`). Only `from-session`-template tasks
  read `tests/metrics.json` (`from-pr` and shipped tasks do not). The verifier records each metric's pass share as `metric.<name>`
  beside `reward` and `integrity`; if `integrity = 0` it omits `metric.*`, and if `tests/metrics.json` is invalid it sets `reward = 0`
  for every trial and omits `metric.*`. A task the wizard generates carries exactly the names you typed (a generated `metrics.json` with
  more, fewer or none requested is refused). On the Evals page, candidate vs. current metric scores show the valid trial count (`n=<count>`)
  and label deltas `measured on <n> trials` unless the gate verdict is `Better` or `Safe`; the gate verdict itself still uses overall
  `reward` and `integrity`. The Value page's **Your metrics** shows each metric's latest score and trend per benchmark and work type,
  comparing runs only within one gate slot (the same suite version, harness, model, reasoning effort and variant), with the same
  `n=` and wording rules. Both count only runs the gate judged, and leave out any run whose gate found a hack or a canary pass, and any
  trial with integrity 0 or a scan-flagged hack. Hack marks made in review after a run was gated apply from that run's next gate.
- **Give eval agents credentials as references.** Harbor saves each run's agent settings in `config.json`, `lock.json` and `result.json` in the
  `harbor_runs` volume, and it redacts an environment value only when its name looks secret (`KEY`, `TOKEN`, `AUTH` and the like). Pass any
  credential you add to a trial as `--ae NAME=${HOST_VAR}`, with the value in the orchestrator's environment: Harbor saves the reference. The
  orchestrator also removes the run's own token from every output file before the copy. Credentials you put in agent kwargs (such as Codex's
  `config`) are saved as given (`docs/evidence/m6-harbor-run-secrets.md`).

### Rotating secrets
Every secret below is an OAuth client secret of one of the kit's service principals. Minting a new one doesn't end the old one: the old
secret keeps working until its own expiry unless you delete it, so every rotation ends with a delete, after the new one is checked.
Nothing else the kit runs holds a long-lived credential: Jobs mint their own runtime tokens, cap-deploy uses its Job's token, and
developers' `ug` sessions sign in with OAuth. Pass a secret only through a pipe or standard input, as the commands below do, never on a
command line, and turn the CLI's debug logging off first (`unset DATABRICKS_LOG_LEVEL DATABRICKS_LOG_FILE`): it prints request and
response bodies, which hold the value.

| Secret | Install mode | Lifetime | Where it lives | Who reads it |
|---|---|---|---|---|
| cap-trial's | both | 90 days | `<catalog>.cap_secrets.cap_trial_oauth` (a Unity Catalog secret) | the eval Jobs, as cap-eval, to start trial Sandboxes as cap-trial |
| cap-provisioning's | MDM rollout only | 30 days | your MDM policy | the provisioning script on each device |
| cap-ci's | terminal / Git CI only | 90 days | your password manager or CI's secret store (GitHub: `DATABRICKS_CLIENT_SECRET`) | CI's plans, deploys and applies |
| cap-probe's | terminal / Git CI, if its workflows run | 90 days | your CI's secret store (`CAP_PROBE_CLIENT_SECRET`) | the scheduled probes, and the policy-accept and installer workflows |
| cap-image-publisher's | only if you push your own task images | as short as the push | your CI's secret store (`CAP_IMAGE_PUBLISHER_CLIENT_SECRET`) | the image workflow |

A workspace-first install has no cap-ci or cap-probe secret: cap-deploy runs with its Job's own token.

**Where an expiry shows:**
- **The command center's Overview** shows each kit SP's newest recorded secret with the days it has left: amber under 21 days, red under
  7. It reads `<catalog>.cap_obs.secret_expiry`, where each mint is recorded (the bootstrap notebook records cap-trial's; you record the
  others, quickstart section 9). The Changes page lists every recorded one.
- **The bootstrap notebook's `secret` row** turns FIX when cap-trial's secret has 14 days or less.
- **The live secrets:** a recorded list can't show an old secret nobody deleted. `databricks service-principal-secrets-proxy list <SP id>
  -o json | jq -c '.[] | {id, expire_time}'` lists each of the SP's secrets by ID and expiry, never by value, as does the SP's **Secrets**
  tab (Workspace settings, Identity and access, Service principals). `<SP id>` is the SP's SCIM ID (`databricks service-principals list`).

#### cap-trial's secret, workspace-first (no terminal)
1. **Pick a quiet time:** outside the nightly canary if it runs (`canary_cron`, 07:00 UTC by default) and not just after an apply, which
   starts the after-change eval when it's on. A running eval Job keeps the value it read at its start; one that starts between steps 3 and 4 fails
   at its start.
2. **Note the current SP secret's ID**, on cap-trial's Secrets tab or with the `list` command above.
3. **Delete the Unity Catalog secret.** In Catalog Explorer: your kit catalog, schema `cap_secrets`, **Secrets** in the Overview pane,
   `cap_trial_oauth`, then the kebab menu, **Delete**, and type its full name. (Or `databricks secrets-uc delete-secret
   <catalog>.cap_secrets.cap_trial_oauth`.)
4. **Mint the new one with the recovery notebook** (`ops/recovery.py`): mode `prepare`, with the installed release's anchor. It mints a new
   secret straight into the Unity Catalog secret, checks it by minting one token with it, grants cap-eval `READ_SECRET` on it again and
   records its expiry. Nothing shows the value. The main notebook's `upgrade` does the same, but only when you're moving to a newer
   release anyway: on the installed release it stops with "there's nothing to upgrade".
5. **Check it took:** `prepare`'s `secret` row reads DONE with the new expiry (a later `check` reads ALREADY), and the command center shows
   it. The mint already proved the secret works (step 4's token); the next eval run proves it end to end.
6. **Delete the old SP secret** (step 2's ID) on cap-trial's Secrets tab, or `databricks service-principal-secrets-proxy delete <SP id>
   <old secret id>`.

Don't replace this secret's value in place: the notebook names the SP secret it minted in the Unity Catalog secret's comment, and an
in-place update keeps that comment, so once the old SP secret is deleted the notebook's `secret` row turns FIX ("cap-trial has no SP
secret its comment names").

**If it's missed:** eval runs can't start their trial Sandboxes and fail at their start; nothing developers use is affected.

#### cap-trial's secret, terminal / Git CI
The quickstart's step 1 made this secret, so the notebook's comment rule above doesn't apply. Replace the value in place, which keeps its
grants:
1. Pick a quiet time, as above, and note the current SP secret's ID with the `list` command.
2. Run quickstart section 9's pipe: step 1's mint block (its first line turns debug logging off), ending in `databricks secrets-uc
   update-secret $KIT_CATALOG.cap_secrets.cap_trial_oauth value --json @/dev/stdin` in place of `create-secret`. It changes the value only:
   the secret's comment and expiry fields stay as they were.
3. Record the new secret's expiry (quickstart section 9).
4. **Check it took:** the command center shows the new expiry; the next eval run starts its Sandboxes.
5. Delete the old SP secret with the `delete` command above.

#### cap-provisioning's secret (MDM rollout)
1. Mint a new one with only the two read scopes and a short lifetime, as in the quickstart's step 8:
   ```bash
   unset DATABRICKS_LOG_LEVEL DATABRICKS_LOG_FILE
   databricks service-principal-secrets-proxy create $CAP_PROVISIONING_ID -o json \
     --json '{"lifetime": "2592000s", "scopes": ["ai-gateway:read", "unity-catalog:read"]}' | jq -r .secret | pbcopy
   ```
2. Paste it into the MDM policy in place of the old one, then clear the clipboard: `pbcopy < /dev/null`.
3. Record its expiry (quickstart section 9; the `list` command prints its ID and `expire_time`), or the command center keeps showing the
   old one.
4. **Check it took:** wait for the policy to reach your devices; on one device, the next provisioning run writes the kit's settings (its
   log ends without an authentication error). It reads the config and lists models; it calls no model.
5. Delete the old one with the `delete` command above.

**If it's missed:** new and re-provisioned devices stop getting the kit's settings. Devices already set keep working until their next
daily run, which then fails to refresh them.

#### cap-ci's and cap-probe's secrets (terminal / Git CI)
1. Mint a new secret with the quickstart's step 1 block (its first line turns debug logging off), and pipe it straight into where you
   keep it: your password manager, or your CI's secret store (GitHub: `gh secret set DATABRICKS_CLIENT_SECRET`, or
   `CAP_PROBE_CLIENT_SECRET`), never printing it.
2. Record its expiry (quickstart section 9), so the command center shows it.
3. **Check it took:** cap-ci: the next CI plan run, or a zero-change bundle plan as cap-ci. cap-probe: the next run of a workflow that
   reads it (the scheduled probes send a few small gateway requests).
4. Delete the old one with the `delete` command above.

**If it's missed:** without cap-ci's, CI can't plan, deploy or apply. Without cap-probe's, the probes, policy-accept and installer
workflows fail; in a quiet workspace, where the probes may be the only traffic, the freshness alert can fire too, if it's running.

#### cap-image-publisher's secret
Mint it just before you push images (the quickstart's step 1 block, into `CAP_IMAGE_PUBLISHER_CLIENT_SECRET`), and delete it after the
push: nothing else reads it. If it's expired, only the next image push fails.

## 8. When things go wrong
**A Studio measurement is running.** Return to the saved study for the current phase, elapsed time
including the queue, and planned work. Each setup has its own row. Each segment represents one
round of attempts across the cases. For example, 14 cases with five attempts and two setups plan
140 trials. The setups can report at different times. A round can finish with excluded attempts.
Model requests show activity and can arrive late. Neither counter establishes a passing score.

Studio checks automatically while the study is open. **Refresh status** reads the same run.
**Open Job run** shows its workspace details if you have access. **Explain this run** asks the
agent about the verified activity and can use model credits. Closing Studio stops the display
updates. Harbor continues checking each Sandbox and handling eligible retries in the workspace.

**Check access to Unity Ontology.** Enter the exact published domain display name when Studio asks
which domain to check. Before the known answers, consistency check and measurement, a temporary
Sandbox checks the three required tools as the trial identity. For a named domain it also checks
the list of domains for one exact match. Each launch rechecks access before model work. With
no domain selected, only tool discovery is checked. The controls do not receive extra tools.

The access check makes no model calls. Temporary compute can incur charges. Seeing a domain
does not verify access to every source, page or snippet. Ask the domain curator about publication
and visibility, and the relevant asset owner about source access. Check the trial service
principal, which can have different access from the app, the evaluation Job and your account.
Studio never grants access.

**Sandbox setup or discovery failed.** The runner can retry a transient discovery failure once
in the same Sandbox. It never substitutes another tool. Harbor can also retry excluded
attempts under the original setup. Studio shows reported retries and any attempts known to remain
excluded. If problems repeat, check that the trial identity can discover the required tools.
Preserve the benchmark and check final coverage before comparing configurations. A new paid
measurement requires separate approval.

**Studio is checking consistency.** Calibration runs the current setup and comparison controls before
the actual measurement. Check the planned trial count before approving. For example, 14 cases with five
attempts and three setups means 210 calibration trials. The measurement has its own approval.

Studio defaults to four workers per setup for the consistency check. Three setups can use up to
12 Sandboxes at once. If model rate limits or Sandbox capacity are tight, clear **Use up to 4
workers per setup for this check** before reviewing the cost to use two workers per setup.
Studies explicitly set to one worker keep that lower default. The review shows the selected
worker count. The trial count, grading rules and worker count for the separately approved
measurement stay the same.

During calibration, Studio can show the Job phase, elapsed time including the queue, completed rounds
reported by every setup, and delayed model activity. Request counts include retries and cannot establish
how many trials finished. **Refresh status** checks the current run without submitting another one.
**Stay on this screen** prevents automatic navigation while the Job continues. If access is denied,
have the workspace administrator check the environment's approver group and access to the study and
action tables. Sign in again for an expired session. Reopen the saved study after access is restored.

**Studio is checking known answers.** The grader tries a reference answer, an empty submission, and any
applicable weak or deliberately flawed answers for each case. Up to three checks run at once in separate
Sandboxes. They consume compute and make no model calls.

Studio shows the number of finished checks when it can verify the running Job's progress. A finished
check can include a scoring error. Wait for the Job to finish before interpreting its report. If a count
is unavailable, **Check again** refreshes the status. You can close the page and reopen the same study.
The next review covers calibration, which can use paid model calls. Check its trial count and cost before
confirming. The study comparison requires its own confirmation.

**An apply stopped while publishing the approved inputs.** Check the failed run, the current install record and the
approval for the original plan. A deployment can have updated its Jobs before the record moves. If the record is
still on the plan's base and the approval is current, use the recovery notebook from the same release. Choose
`apply`, enter the original change ID and `plan_run`, then verify the completed record and the installed suite.
An older release that failed with “Argument list too long” during a directory rename needs operator recovery
before retrying. Preserve the existing files and the approval for inspection.

The deployer uploads individual files without overwriting existing objects. It checks the entire snapshot before
publishing its `INPUTS` manifest. A retry can finish a matching incomplete upload. Conflicting bytes, links or
unlisted files require investigation. Never edit an existing snapshot or the install record by hand.

**All kit service principals were deleted** (an automated account-wide sweep did this once, on 2026-11-01; recovery took about an hour).
The order that worked then, with a human admin doing the first steps. Since 2026-11-04 Terraform no longer creates the principals: step 1
is now the admin re-creating them as in `docs/quickstart.md` step 1, and the rest follows with the new IDs.
1. Remove stale Terraform state for rule sets whose principal is gone, then apply, targeted, the principals, the CI principal's admin
   membership and the eval principal's rule set.
2. Mint new 90-day secrets for cap-ci and cap-probe (quickstart step 1) straight into where you keep them (your password manager
   or CI's secret store), and record their expiry (quickstart section 9).
3. Put the new principal IDs into the repo (bundle variables, the Terraform CI client ID, the workflows). Leave `kit_folder` alone.
4. Apply Terraform in full as the human admin. The bundles' plan cannot run until the CI principal has catalog `MANAGE`.
5. Merge a bundles PR so CI deploys as the new principal, which recreates its database role. Then grant the new role membership in the
   state-owner role and re-assign the owner of the T0 views (a deleted owner shows as unknown and breaks the dashboard and alerts).
6. Merge a Terraform PR with the new CI client ID; its plan must be empty. Then merge a PR that updates the client IDs in the probe, policy
   and image workflows.
Services created by the deleted principal are affected too: see "Who owns the org services" in section 3. The image publisher's secret is
re-minted only before the first image push.

**An alert will not clear.** The usage lag is about half an hour, a burn alert clears when the bad rows leave its window, and the 6 hour
alert only re-evaluates hourly.

**A model service answers 404.** Check `config/<env>/kill-switch.json` before anything else.

**A client refuses a model, or the gateway says `403 … is no longer available`.** Claude Code refuses a model that is not in the managed
`availableModels`. The 403 means the request used a retired bare name; use the service's full Unity Catalog name
(`<catalog>.<schema>.<service>`).

## 9. What the kit cannot do yet
- Limit models server-side without the `system.ai` change (section 3): the coding-agent config's model list is applied by the client.
- Show refused requests in the usage table, or alert on them.
- Create the built-in usage dashboard or the unified trace table from code.
- Let a developer read only their own traces in the plugin's tables (the spans carry no trusted user column; the filter hides all rows from writers instead).
- Change a model service's owner in place.
- Give a daily spend limit, expiring overrides or self-service raises (monthly limits only).
