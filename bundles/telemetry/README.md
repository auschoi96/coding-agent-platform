# Telemetry: dashboard, alerts and a Genie space

The T0 dashboard, the SQL alerts and a Genie space, all reading the `cap_obs` views that `infra/terraform/workspace` creates. Deploy it
after those views exist. The alerts run on the kit's SQL warehouse and email `alert_email`.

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
- **There is no probe-absence alert.** It was removed (Austin, 2026-11-02): in dev it flapped whenever the scheduled probes were
  skipped or the runner was offline, and it said nothing about the gateway. The freshness alert still fires when all traffic stops.
- **Version mix is a dashboard panel, not an alert.** Cost and config drift aren't alerts either. Spend limits are in
  `infra/terraform/account`.

## Injecting a fault
- **Real fault (end to end, includes the data lag).** Send malformed requests to a live model service as `cap-probe`. The gateway logs
  them as 400s. Twenty or more in an hour pushes the fast-burn alert over its floor.
- **Threshold fault (tests the alert path only).** Deploy as `cap-ci` with a variable that makes today's data a breach, for example
  `~/.cap-dev/scripts/bundle-ci.sh telemetry deploy --var usage_freshness_minutes=1`. Restore by dispatching the `bundles` workflow
  on `main`. To fault the time-to-first-byte alert in a quiet hour, also set `--var min_requests_fast=1`: it shares that request floor with the
  fast-burn alert (in the 2026-11-02 test the hour's model traffic was 8, 5 and 5 requests per service, below the default 10).
- **Fault-to-alert time** is the gap between the fault and the alert's first `TRIGGERED` evaluation. Read it live from the alert
  (`databricks alerts-v2 get-alert <id>`, fields `state` and `last_evaluated_at`). `system.alert.alert_evaluation_history` records the
  same evaluations, but it lagged by an hour or more in dev, so use it for the record rather than for timing.
