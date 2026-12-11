# Telemetry: dashboard, alerts and a Genie space

The T0 dashboard, the SQL alerts and a Genie space, all reading the `cap_obs` views that `infra/terraform/workspace` creates. Deploy it
after those views exist. The alerts run on `warehouse_id` and email `alert_email`.

**The five alerts ship paused** (`alert_pause_status`, default `PAUSED`). Running, they query the warehouse 216 times a day (four every
30 minutes and one hourly, 5 to 10 minutes apart), so it rarely stops: in the kit's own workspace a Small serverless warehouse with a
10-minute auto-stop used about 146 DBU a day, almost all of it from these alerts. To turn them on, set `alert_pause_status: "UNPAUSED"` under
`bundles.telemetry` in `config/<env>/kit.yaml` and deploy again; a 2X-Small serverless warehouse with the shortest auto-stop keeps the cost down.

## Precomputed 7-day usage rollup (`[cap] Usage rollup`)
`resources/jobs.yml` deploys the scheduled SQL job `[cap] Usage rollup` (`cap_usage_rollup`), which refreshes the two kit-owned Delta rollup tables
(`cap_obs.service_usage_7d_rollup` and `cap_obs.service_usage_daily_7d_rollup`) from `cap_obs.gateway_daily` and `cap_obs.gateway_cost_daily` via
atomic `INSERT OVERWRITE TABLE` (`src/refresh_service_usage_7d.sql` and `src/refresh_service_usage_daily_7d.sql`). The Command Center's hot 7-day
usage queries read only these rollup tables instead of compiling the system-table views on every page load.
- **Cadence (`usage_rollup_cron`):** provisional default `0 5 */6 * * ?` (every 6 hours UTC, `usage_rollup_pause_status: "UNPAUSED"`). See the variable description in `databricks.yml` for the measured warehouse auto-stop and `system.billing.list_prices` DBU cost math.
- **Cold start after first apply:** the tables are created empty by Terraform; trigger one `Run now` of `[cap] Usage rollup` immediately after apply so the Command Center shows rolled-up numbers instead of `awaiting first rollup`.
- **Stale guard:** every row carries `refreshed_at`; if the newest `refreshed_at` is older than 12 hours (`2 × cadence`), the Command Center flags `usage stale since <time>`.

## Asking what happened in a session (Genie)
The space "[cap] Gateway: debug a session" (`resources/genie.yml`) answers questions about `cap_obs.gateway_requests`: which sessions
failed, what one session did, failure rate by agent version, time to first byte by service, the busiest callers. It has **no prompt text**;
the trace tables are deliberately not attached. Rows are 25 to 27 minutes behind real time, and the space says so.
- Only `alert_email` can run it. Add your admins' group to `permissions` in `genie.yml`; the `requester` column holds user emails.
- It uses the success definition below. If you change that definition, change the `status_code` description and the example queries in
  `genie.yml` too.
- Genie is not deterministic: a saved example query is guidance, not a guarantee (`docs/evidence/m5-genie-debug-space.md`).

## SLIs, targets and alerts
| SLI | Definition | Default | Alert |
|---|---|---|---|
| Success rate | 2xx over all requests except 403 and 429, per service type (model, MCP) | 99% (`success_slo`) | `gateway_success_fast_burn`: last hour, error rate above 14.4 times the error budget (`fast_burn_factor`), at least 10 requests. `gateway_success_slow_burn`: last 6 hours, above 6 times (`slow_burn_factor`), at least 30 requests |
| Time to first byte | p95 over 2xx model requests, last hour, per service | 60 s (`ttfb_p95_ms`), at least 10 requests | `gateway_ttfb` |
| Freshness | Age of the newest usage row | 90 min (`usage_freshness_minutes`) | `usage_freshness` |
| Runaway | Requests from one requester in an hour | 1000 (`runaway_requests_per_hour`) | `usage_runaway` |

Each alert's query returns a count and the alert fires above 0, so every threshold is a bundle variable.

Why these choices:
- **403 and 429 are left out** of the success rate: they are the platform doing its job (a killed service, a rate limit). Other 4xx count
  as failures, because in dev every 400 was a real kit defect (the Codex reasoning-effort error, the missing coding-agent-mode header).
- **A burn rate, not a raw error rate.** An error rate of 14.4 times the budget over an hour uses about 2% of a 30-day budget; 6 times
  over six hours uses about 5%. The minimum request counts keep a quiet hour from paging.
- **The time-to-first-byte default is loose on purpose.** Over 3 days of dev traffic the worst hourly p95 was 48 s on `coding_default`
  (long generations) and 2.6 s on `coding_fast`. A tight shared threshold would page constantly; set yours from your own baseline.
- **Checked against history.** Replaying the success query over the dev data, the fast-burn alert would have fired three times in three
  days. Each was a real defect window, and the quiet hours stayed quiet.

Limits:
- **Every alert is late by the data lag.** Usage rows land about 25 minutes after the request, so no alert here beats that.
- **A killed service isn't visible.** Refusals after the kill switch (`404`) aren't logged in the usage table
  (`docs/evidence/m2-kill-switch.md`), so no alert here sees them. The scheduled probes failing is the signal.
- **There is no probe-absence alert.** It was removed: in dev it flapped whenever the scheduled probes were
  skipped or the runner was offline, and it said nothing about the gateway. The freshness alert still fires when all traffic stops.
- **Version mix is a dashboard panel, not an alert.** Cost and config drift aren't alerts either. Spend limits are in
  `infra/terraform/account`.

## Injecting a fault
- **Real fault (end to end, includes the data lag).** Send malformed requests to a live model service as `cap-probe`. The gateway logs
  them as 400s. Twenty or more in an hour pushes the fast-burn alert over its floor.
- **Threshold fault (tests the alert path only).** Deploy as `cap-ci` with the alerts running and a variable that makes today's data a
  breach, for example `databricks bundle deploy -t kit --var alert_pause_status=UNPAUSED --var usage_freshness_minutes=1` with the environment's
  values loaded (quickstart step 3; `-t dev` in the kit's own workspace). Restore
  by deploying again without the variables (or, with CI, by dispatching the `bundles` workflow on `main`). To fault the time-to-first-byte alert in a quiet hour, also set `--var min_requests_fast=1`: it shares that request floor with the
  fast-burn alert (in the 2026-11-02 test the hour's model traffic was 8, 5 and 5 requests per service, below the default 10).
- **Fault-to-alert time** is the gap between the fault and the alert's first `TRIGGERED` evaluation. Read it live from the alert
  (`databricks alerts-v2 get-alert <id>`, fields `state` and `last_evaluated_at`). `system.alert.alert_evaluation_history` records the
  same evaluations, but it lagged by an hour or more in dev, so use it for the record rather than for timing.
