# Visibility during calibration

The status panel reads the study revision and launch audit as the signed-in user, verifies the Job's
identity and run parameters, and uses the Job's task states to describe its phase. Missing optional
details leave the ordinary status check available. The numeric Job link uses the configured workspace.

Harbor runs the setups concurrently within a round and waits for all setups before the next attempt.
Studio displays only consecutive rounds with a successful Harbor exit recorded for every expected
setup. A round can still have excluded trials or retries. The final Job state and matching calibration
receipt remain necessary for measurement review.

The optional activity query reads just the aggregate count of tagged trial identifiers, request count,
request errors and most recent request time from the workspace's gateway request view. It uses the
signed-in user's permissions, the verified run's tags and a bounded time window. A slow statement
requests cancellation after five seconds. Missing activity is unavailable evidence. No prompt,
response, user identity, individual trial identifier or raw log is returned by this status feature.

## Reproduction

- Run `tests/admin/server/studio-launch-history.test.ts` for permission refusals, the binding to a
  specific run, queue and scoring states, out-of-order markers and unavailable usage.
- Run the Studio `TrustCheckController` and `TrustCheckPanel` tests for initial and resumed checks,
  elapsed time, known workload before approval, delayed activity, and withholding further actions
  until the matching result is available.
- In a read-only observation of a 14-case, five-attempt calibration with three setups, all three
  processes reported first-round exits after 592 to 597 seconds. The workspace usage feed lagged by
  several minutes. These timings describe one run. This change does not modify its execution policy.
