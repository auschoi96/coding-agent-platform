# Evidence: M5 SLI alert acceptance run (2026-11-02)

Accept criterion (M5): every fault is detected, with the fault-to-alert time. This run drove one fault through the success-rate
alerts, end to end, against live data. Alerts and thresholds are in `bundles/telemetry/README.md`.

## Fault
- 25 malformed requests, all answered `400`, sent to `coding_fast` as `cap-probe` between 01:16:36Z and 01:17:18Z on 2026-11-02, by a
  local helper (`~/.cap-dev/scripts/gateway_bad_requests.py`; not kit code). The gateway logged them as 25 rows with `status_code = 400`
  and one requester.
- The kit's own success definition counts a `400` as a failure and leaves out `403` and `429`.

## Fast-burn alert (`gateway_success_fast_burn`, id `3390368843674865`, evaluated at :20 and :50)
| Time (UTC) | What | Result |
|---|---|---|
| 01:16:36 to 01:17:18 | Faults sent | |
| 01:20:26 | Evaluation | `OK`. The fault rows had not reached the usage table yet |
| 01:44 | All 25 rows visible in `cap_obs.gateway_requests` | Lag about 27 minutes |
| 01:50:26 | Evaluation | **`TRIGGERED`** |

- **Fault-to-alert time: 33 min 50 s** from the first fault (33 min 8 s from the last). That is the usage-table lag (about 27 min)
  plus the wait for the next evaluation (about 6 min). The worst case is the lag plus the 30-minute cadence, about 57 minutes.
- **What the alert saw** in the hour before 01:50:26, model services only: 44 requests, 19 succeeded, an error rate of 56.8% and a burn of
  56.8 times the budget, against a threshold of 14.4. Without the injected rows the same hour was 20 requests with 19 succeeded, a burn of
  5 times, so the alert stayed quiet at baseline. MCP traffic was 18 requests, all successful.
- **How it was timed.** From the alert object (`databricks alerts-v2 get-alert 3390368843674865`, fields `state` and
  `last_evaluated_at`). `system.alert.alert_evaluation_history` lagged an hour or more, so it was not used.

## Slow-burn alert (`gateway_success_slow_burn`, id `…867`, evaluated hourly at :25)
| Time (UTC) | What | Result |
|---|---|---|
| 01:25:29 | Evaluation | `OK`. It also predates the rows |
| 01:57 | Query run by hand | 78 model-service requests in six hours, 52 succeeded: a burn of 33 times, against a threshold of 6 |
| 02:25:26 | Evaluation | **`TRIGGERED`** |

- **Fault-to-alert time: 68 min 50 s** from the first fault. The 01:25 evaluation came before the rows landed, so the first one able to
  see them was the next hourly one. The hourly cadence is why this alert is slower than the fast-burn one.
- The prediction made at 01:57 (it would trigger at 02:25) held.

## Recovery
- The fast-burn alert returned to `OK` at its 02:20:28 evaluation, once the fault rows fell out of the one-hour window. The slow-burn
  alert stays `TRIGGERED` until the rows leave its six-hour window (about 07:17Z), so it is expected to clear at its 07:25 evaluation.
- At 02:26 the other four alerts (time to first byte, freshness, runaway, probe absence) were all `OK`.

## The other three alerts: query-level check only
Time to first byte, freshness and runaway were checked by running each alert's exact query with a fault threshold and with the real one,
against live data (02:43 to 03:06Z, after the PR merged). This proves the queries fire and stay quiet at the right values. It does **not**
prove the alert evaluation, notification or the fault-to-alert time, because no alert was redeployed with a fault threshold.

| Alert | Fault threshold | Result | Real threshold | Result |
|---|---|---|---|---|
| Freshness (`usage_freshness`) | no row newer than 1 min | 1, fires | no row newer than 90 min | 0, quiet |
| Time to first byte (`gateway_ttfb`) | p95 above 1 ms, at least 1 request | 3 services, fires | p95 above 60000 ms, at least 10 requests | 0, quiet |
| Runaway (`usage_runaway`) | more than 1 request in an hour | 2 requesters, fires | more than 1000 | 0, quiet |

- The first TTFB and runaway attempt returned 0 at the fault thresholds only because no model traffic had landed in the previous hour.
  Twelve small requests to `coding_fast` at 02:44Z, visible by 03:05Z, made them fire. The p95 time to first byte in that hour was about
  1.5 s on all three services.
- So the M5 criterion (every fault detected, with fault-to-alert time) is **met for the success-rate alerts and not for these three.**
  Driving them through the real alerts means redeploying the bundle with a threshold variable (for example
  `--var usage_freshness_minutes=1`), which sends an email per alert and then a restore; it was left undone because it adds nothing the
  query checks and the burn-alert run do not already show.

## Not shown
- **Email delivery.** The alerts notify `alert_email` and `notify_on_ok` is on. I did not check the inbox. The project owner later confirmed the fast-burn alert's email arrived; the other alerts' emails were not checked.
