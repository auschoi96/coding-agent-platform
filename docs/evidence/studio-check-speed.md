# Studio grader checks and suite loading

## Scope

The known-answer Job still generates all controls and exclusions before grading. It schedules at most
three controls concurrently, with separate working directories and run IDs. One coordinator owns the
environment for the worker pool. It collects results by their original indices and waits for active
workers on a fatal error. A failed batch cannot publish a partial report. Calibration, paid measurement,
scoring, and the study lock are unchanged.

The launch history route resolves the user's authorized study, action, Job, parent run, and single task
before requesting progress. It returns counts only for a continuous sequence of matching progress
markers. A count includes controls that completed with scoring errors. A full count cannot mark a Job
successful. Missing, stale, truncated or unreadable output leaves the normal status check available.

Setup selects the suite named in the study. The full library has a separate unfiltered read. Installed
metadata reads use the signed-in user's permissions and verify the manifest and file hashes. A transport
failure can fall back to the same user's SQL reader with the same limits and checks. No data is cached
across requests.

## Reproduction and limits

- `tests/harbor/test_known_answer_parallel.py` covers out-of-order execution, error accounting, the
  maximum concurrency, restoring the environment and preserving the original report order. An offline
  comparison of 42 controls with synthetic scores, including a false acceptance, a false rejection and
  one unscored control, returned identical staged trees and report fields except time and location.
- `tests/admin/server/studio-launch-history.test.ts` and `TrustCheckController.test.tsx` cover task identity,
  unavailable output, polling and withholding the paid action until the Job succeeds.
- `tests/admin/server/tasks-staging-suites.test.ts` checks selected membership, compact YAML, compiled
  metrics, bounds, tampering, access isolation, SQL fallback and lock data. In a local replay of 39 tasks
  and six custom suites, the previous listing requested 163 SQL statements. With the Files API available,
  the full library requested 119 distinct file reads and three SQL statements. Setup for a 14-task suite
  requested 46 distinct file reads and the same three statements.

These are request counts and simulated grader results. Actual duration depends on workspace capacity,
Sandbox startup and file access. No paid comparison or change in business performance follows from these tests.
