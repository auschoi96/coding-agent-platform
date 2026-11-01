# Evidence: M1 step 5, probes, negative tests and T0 (2026-10-31)

## Negative tests
Calls went straight to `/ai-gateway/anthropic/v1/messages` (`max_tokens` 8) as each SP. A local helper read the SP's OAuth secret from
its UC secret into memory only and used `urllib`, because the SDK's client retries 429s.

### 429: rate limit for `cap-probe` (fault injection)
`bundles/core` now gives `cap-probe` its own limit on both org services (`RATE_LIMIT_KEY_SERVICE_PRINCIPAL`, variable
`probe_requests_per_minute`, default 30, a runaway guard). The test deployed `--var probe_requests_per_minute=1` and then redeployed the default.

| Time (UTC) | Event |
|---|---|
| 19:45:06–08 | Baseline at 30/min: 2 × 200 |
| 19:45:19.8 | Model service `update_time` with limit 1 |
| 19:45:25–19:46:40 | 10 more calls, all 200: the new limit wasn't enforced yet |
| 19:47:16 onward | `429 {"error_code":"REQUEST_LIMIT_EXCEEDED","message":"User defined rate limit(s) exceeded for 'austin_choi_coding_agent_sandbox.cap_gateway.coding_fast'. Requests-per-minute (RPM) rate limit exceeded for service principal"}`. After that, about one 200 per minute and 429 for the rest (9 × 429 over four minutes). |
| 19:57:12 | Default (30) redeployed; the next `bundle plan` shows 0 changes |

- **Propagation:** a limit change took effect 80–115 s after the update.
- **Enforcement is approximate:** at 19:47:16 one second had a 429 followed by a 200.
- **Usage table:** `system.ai_gateway.usage` holds exactly the calls made: `cap-probe` on `coding_fast`, 15 × 200 and 9 × 429 between 19:45 and 19:50.

### 403: an SP without `EXECUTE`
| Identity | Rights | Result |
|---|---|---|
| `cap-image-publisher` | No workspace entitlements; `USE_CATALOG` plus `cap_images` grants only | `403 "This API is disabled for users without the databricks-sql-access or workspace-access or workspace-consume entitlements"`. This is the **entitlement gate**, which rejects before any UC check, so it doesn't test the grant. |
| `cap-ci` (Austin approved this call) | Workspace admin; on `coding_fast` only `MANAGE` inherited from the catalog (UC effective permissions), no `EXECUTE` | `403 {"error_code":"PERMISSION_DENIED","message":"User does not have permission to use model service 'austin_choi_coding_agent_sandbox.cap_gateway.coding_fast'"}`. This is the **UC grant check**. Catalog `MANAGE` doesn't imply use of a service. |
| `cap-probe` (control) | `EXECUTE` on both services | 200 |

**Neither 403 is in `system.ai_gateway.usage` (gap 32).** At 21:35 UTC the table has no `status_code = 403` row for this workspace on 2026-10-31. That covers `cap-ci`'s UC denial (19:57), `cap-image-publisher`'s entitlement 403 (19:46) and step 4's legacy-model 403s. The 429s from 19:47 were present by about 20:32. So the dashboard's KPI shows 429s only, and denials have to come from `system.access.audit`.

## Probes workflow (`.github/workflows/probes.yml`)
- **Schedule:** every 30 minutes, plus `workflow_dispatch`, plus PRs that touch `clients/`, `policies/` or the workflow.
- **Runner:** the self-hosted `cap-dev` runner.
- **Steps:**
  1. Build `clients/Dockerfile`.
  2. Mint a 1h `cap-probe` bearer (curl and jq; the secret goes to curl on stdin and the token is masked).
  3. In one fresh container, run ug's official bootstrap, whose probe makes a real inference on `coding_default`. Then run `ug claude --model …coding_fast -p` with `--output-format stream-json`, which asks Genie One one question.
  4. `jq -e` asserts three things: `mcp__system-ai-genie_one_mcp__genie_ask` was called, no tool result is an error, and the run's `result` isn't an error.

**Local rehearsal:** the workflow's own `run` steps, run in order on the laptop as `cap-probe` with the laptop mirrors as the repo variables, all exit 0. Genie answered "613 catalogs", from 5 turns on `coding_fast`. The same flow had passed earlier on `coding_default`.

### Findings
- **`claude plugin eval` can't run probe cases against Unity Gateway (Claude Code 2.1.312, gap 30).**
  - The eval runner starts each case in a confined child process. It gets a temporary `HOME`/`CLAUDE_CONFIG_DIR` and a snapshot of the managed policy, which includes the kit drop-in's `apiKeyHelper`. Its environment is rebuilt, and of the caller's variables only `EVAL_*` pass through (the case-environment builder in the 2.1.312 binary).
  - So `ug auth-token` finds no credential. With `DATABRICKS_BEARER` set in the parent, the case still failed: `apiKeyHelper failed: exited 1: ERROR Databricks CLI returned no access token for https://fe-sandbox-…`, scored 0 "on an API error".
  - The suite layout itself worked (`--eval-dir evals/probes`, `tool_used` grader, ablation `none` when no plugin resolves). The case was removed rather than shipped broken.
- **`claude plugin eval` publishes its HTML report to claude.ai by default** "when your account supports it" (`--no-publish` keeps it local; `--publish-report` requires it). This corrects the plan's earlier "no publish flag" fact. Any kit use of plugin eval must pass `--no-publish`.
- **The `apiKeyHelper` needs `ug` on `PATH`.** The bootstrap installs `ug` in `~/.local/bin`. A shell without that directory on `PATH` gets `apiKeyHelper failed: exited 127: ug: not found` on every call.
- **Claude Code's `total_cost_usd` is meaningless for org model IDs.** It reported $0.17 for a `coding_default` (Sonnet) probe and $0.46 for the same probe on `coding_fast` (Haiku), because it doesn't recognize the IDs. Cost comes from billing (`cap_obs.gateway_cost_daily`).
- **ug's bearer escape hatches.** `ug` takes an SP credential only as `DATABRICKS_BEARER` or `DATABRICKS_BEARER_COMMAND`; the command is `shlex`-split and not run through a shell (`databricks/unity-gateway@5f72236` `src/ucode/databricks.py` L1410–1449). The Databricks CLI's `auth token` is U2M only ("M2M authentication using a client ID and secret is not supported"), so CI mints the bearer itself.

## T0 views (`infra/terraform/workspace/t0_views.tf`)
- **Why Terraform:** bundles have no view resource (CLI 1.23 `bundle schema`), and SQL file tasks can't template a workspace ID into a persisted view (no `current_workspace_id()`: `UNRESOLVED_ROUTINE`). `databricks_sql_table` (`table_type = "VIEW"`) templates `catalog` and `workspace_id` and is drift-checked by the next plan.
- **The views:**
  - `cap_obs.gateway_requests`: one row per request, flattened `session_metadata` / `mcp_metadata` / `token_details`;
  - `cap_obs.gateway_daily`: per day × service × requester × coding agent: requests, 2xx / 403 / 429 / 5xx, tokens, p50/p95 latency and TTFB over 2xx only;
  - `cap_obs.gateway_cost_daily`: `system.billing.usage` × `list_prices`, keeping `AI_GATEWAY` rows and model-serving rows that carry `usage_metadata.ai_gateway`.
- **Ad-hoc check:** each view's SQL, rendered for dev, ran on the Serverless Starter Warehouse. The requests and daily views showed today's `cap-probe` and developer rows. The cost view attributes `MODEL_SERVING` DBUs to `cap_gateway.coding_default` / `coding_fast` through `usage_metadata.ai_gateway.endpoint_name`, plus separate small `AI_GATEWAY` rows per service.
- **Provider behavior (scratch config, local state, view `cap_obs.zz_tf_view_test`, since destroyed):** after the apply, `plan -detailed-exitcode` exits 0. A changed definition plans as `update in-place`, adds the new column, and the next plan exits 0 again. Views aren't dropped and recreated, so grants on them survive.
- **CI identity:** `cap-ci` had only `MANAGE` / `USE_SCHEMA` on `cap_obs`, inherited from the catalog, and no `CREATE_TABLE`. The module now grants it `USE_SCHEMA` + `CREATE_TABLE` on `cap_obs` (`databricks_grant.obs_ci`), and the views depend on that grant. The local plan as `cap-ci` shows `4 to add, 0 to change, 0 to destroy`.
- **Applied by CI (PR #6, run `41243263004`):** `Apply complete! Resources: 4 added, 0 changed, 0 destroyed`. The views are owned by `cap-ci`, and the next local plan exits 0.
- **Readers need an explicit grant.** As the catalog owner, the developer got `INSUFFICIENT_PERMISSIONS … does not have SELECT on Table '…cap_obs.gateway_requests'`. Owning a parent lets you grant on the objects beneath it, but doesn't let you read objects someone else owns. The module now grants `USE_SCHEMA` + `SELECT` on `cap_obs` to `var.obs_readers` (dev: the developer; production: a platform-admin account group). The dashboard (viewer's rights) and the alert (owner's rights) both depend on it.
- **Shared FE metastore:** every principal checked (`cap-ci`, `cap-probe`, the developer) has `SELECT` on catalog `system`, inherited. A customer metastore normally restricts system tables, which is why the views (owner's rights) exist.

- **Reader grant applied by CI (PR #7, run `41243819592`):** 1 added. The developer then read all three views (223 requests; list cost 0.1965 for the day so far).

## First CI probe run (PR #6, run `41243097061`)
The repo secret `CAP_PROBE_CLIENT_SECRET` and the variables `NPM_REGISTRY` / `UV_DEFAULT_INDEX` were set at 21:16 UTC, and the PR's run passed on the self-hosted runner. Genie answered "611 catalogs". Its last gateway success (21:23:47) is the latest `cap-probe` 2xx in `cap_obs.gateway_requests`.

## T0 dashboard and absence alert (`bundles/telemetry`)
- **Dashboard** `01f1d57278dc11cb8d2cfbb84d5df881` "Coding-agent gateway (T0)": deployed and published by the bundle, `embed_credentials: false` (viewers query with their own rights). Every dataset ran. PR #8 dropped the 403 tile (gap 32); the redeploy at 21:47:34 published that revision. The developer checked the published dashboard in a browser.
- **Alert** `2773025456565831` "[cap] No successful cap-probe gateway request in 120 min":
  - `count(*)` of `cap-probe` 2xx rows in `cap_obs.gateway_requests` over the window, `LESS_THAN 1`, `notify_on_ok`;
  - email to the developer;
  - quartz `0 15/30 * * * ?` UTC, i.e. offset 15 minutes from the probe cron;
  - it runs as its owner, which is why the owner is in `obs_readers`.

### Alert fault injection
| Time (UTC) | Event |
|---|---|
| 21:23:47 | Last `cap-probe` 2xx (PR probe run) |
| 21:33 | `bundle deploy --var probe_absence_minutes=5` |
| 21:45:27 | First scheduled evaluation: **TRIGGERED** (`evaluation.state`, `last_evaluated_at` from `alerts-v2 get-alert`). The developer received the email. |
| 21:47:34 | Redeployed from `main` without `--var`: window back to 120 min; the next `bundle plan` shows 0 changes |
| 22:15:31 | Next evaluation: **OK** (the 21:23 success is inside 120 min) |

- **Detection latency in a real outage:** the query filters on `event_time`, the request time, so the usage table's ingestion lag doesn't delay detection. It narrows the window instead. A probe outage starting at T fires at the first evaluation after T + 120 min, so 120–150 min.
- **False-alarm margin:** with a 30-min probe cadence and about 45 min of usage lag, a healthy window still holds about two landed probe rows. If GitHub skips or delays scheduled runs, the margin shrinks.
- **Evaluation history:** by 22:18, `system.alert.alert_evaluation_history` had the 21:45 row (`evaluated_state` TRIGGERED, source value 0, 21:45:06–21:45:27, `notified_subscriptions` = the developer, `failed_subscriptions` empty). Later rows: 22:15 OK (source value 52) notified the developer (`notify_on_ok`); 22:45 OK (13) notified no one, because the state didn't change.

## Audit recheck (`system.access.audit`, high-water mark 21:33 at 21:48)
The audit lag was about 15 min, not hours.
- **Gateway model calls aren't audited at all (gap 32, widened).** At 19:57:05 `cap-ci` minted its token (`mintOAuthToken`, `oidcTokenAuthorization`) and then has no row for its denied `coding_fast` call. `cap-probe`'s successful 21:23 run has no row for its Claude calls either. What it does have:
  - `unityCatalog.listModelServices` (ug);
  - `mcpService.mcpCall` per JSON-RPC method, with `tool_name` and `is_write`;
  - `genieChat.createGenieChatResponse`.

  So a model-service denial is in neither the usage table nor audit. MCP denials are in audit.
- **Coding-agent config publishes leave no action (gap 29 holds).** Around the 06:44 publish, `cap-ci`'s rows are tokens, Lakebase credentials, and `getModelService` / `getMcpService` (403, then 200 at 06:52). There's no coding-agent-config or gateway action in audit for 2026-10-30/31.
- **MCP 403 noise:** every Genie One session starts with `server/discover`, which returns `403 DisabledMcp20260728Method` (the 2026-07-28 MCP spec's discovery method is disabled). The client (`python-httpx2/2.16.0`) then falls back to `initialize`. That's 32 of `cap-probe`'s `mcpCall` 403s on 2026-10-31. An audit-based MCP-denial alert has to exclude this error.

## Scheduled runs
- **Scheduled probe runs: working.** The workflow reached `main` with PR #6 (merged 21:22) and was `active`, but GitHub created no run for any slot from 21:30 to 23:30. A manual dispatch on `main` (run `41251297372`, 23:09) passed every step (`num_turns` 8, "611 catalogs"). **The first scheduled run, `41255949173`, was created at 2026-11-01 00:15:30**, about 15 min after the 00:00 slot, and passed (`{"is_error":false,"num_turns":9,"result":"You can see **612 catalogs**."}`, finished 00:28). New schedules take time to start, and :00/:30 slots run late.
