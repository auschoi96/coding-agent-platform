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

## Not yet shown
- **The other three alerts** (time to first byte, freshness, runaway) were dry-run on history in step 1 but have not been driven by a
  fault, so the M5 criterion is **not yet met for them**. They can be tested with threshold faults after the telemetry PR merges (for
  example `--var usage_freshness_minutes=1`), which test the alert path but not the data lag.
- **Email delivery.** The alerts notify `alert_email` and `notify_on_ok` is on. I did not check the inbox.
