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
- That check proved the queries, not the alerts. The three alerts were then driven through the real alert objects (next section).

## The other three alerts through the real alerts (threshold faults, 2026-11-02)
`cap-ci` deployed the telemetry bundle with four variables changed, finishing at **06:55:47Z**: `usage_freshness_minutes=1`, `ttfb_p95_ms=1`,
`runaway_requests_per_hour=1`, and `min_requests_fast=1`. The last one was needed because the time-to-first-byte alert shares the floor of
10 requests with the burn alerts, and the hour's model traffic was 8, 5 and 5 requests per service. The plan before the deploy was 4 updates, no
recreates. Time was read from each alert object (`state`, `last_evaluated_at`), polled every minute.

| Alert | Schedule | First `TRIGGERED` evaluation | After the deploy | Back to `OK` after the restore |
|---|---|---|---|---|
| Runaway requester | :00 and :30 | 07:00:27Z | 4 min 40 s | 07:30:27Z |
| Time to first byte | :05 and :35 | 07:05:27Z | 9 min 40 s | 07:35:20Z |
| Usage freshness | :10 and :40 | 07:10:27Z | 14 min 40 s | 07:40:27Z |

- The restore was the `bundles` workflow dispatched on `main` (finished 07:13:12Z). The telemetry plan was then empty (0 changes, 8 unchanged) and the four
  alerts had their default names again. Each alert went back to `OK` at its first evaluation after the restore.
- **The fast-burn alert did not evaluate while its floor was 1.** It evaluated at 06:50:22Z and again at 07:20:28Z, after the restore, and read `OK` both times.
- **What the times mean.** They are set by the alert schedule (every 30 minutes) and by when the deploy finished, not by the usage-table lag, because the
  thresholds were the fault. The real-fault time for freshness would add the 25 to 27 minute lag. Real faults for time to first byte (slow responses) and
  runaway (over 1000 requests in an hour) were not produced.
- **The M5 criterion** (every fault detected, with fault-to-alert time) is now met for all five alerts: two by real faults (fast and slow burn) and
  three by threshold faults.

## Not shown
- **Email delivery** is confirmed by the project owner, who read their inbox: the fast-burn alert's email, and all six emails of the threshold-fault run (three alerts and three recoveries). The slow-burn alert's email and the burn alerts' recoveries were not reported on. I did not read the inbox myself.
