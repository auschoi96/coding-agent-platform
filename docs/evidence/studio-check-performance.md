# Consistency checks and saved studies

## What changes

Each calibration defaults to four workers per setup unless the study explicitly uses one.
Clearing the option selects two workers for a standard study or one for a single-worker study.
A 14-case study with five attempts and three setups still plans 210 trials. The separate measurement
uses the worker count sealed in the study. Changing speed cannot bypass the study reservation.
The guided and manual tests in `TrustCheckController.test.tsx` compare the default and lower
settings with the prepare request and review card. A mismatched worker count blocks confirmation.
Cancelling a review keeps the selected count for that visit. Opening a different study or
revision resets the selection.

Studio checks status every 15 seconds during scoring. When the Job reports that it is finishing,
or all known-answer checks have reported, Studio asks again after five seconds for up to six
reads, then every 15 seconds. These delays start after a response. Hidden tabs pause this
polling. A successful Job and a matching saved calibration result are still required.

The server checks caller identity and membership concurrently. It waits for both before reading
protected study data or writing anything. A successful revision append returns the saved study.
The editor checks its ID and revision and skips a second detail request. A conflicting save still
loads the latest revision for review. Creating a draft and locking the criteria skip readiness
discovery for the intermediate draft. If locking fails, the draft stays available.

## Local comparison

These measurements compare the previous implementation with the new one on synthetic files.
Each time is the median of three runs. They exclude model calls, Sandbox startup, copying
artifacts to cloud storage, Spark writes and warehouse startup.

| Work | Previous | Updated |
| --- | ---: | ---: |
| Build rows for 70 saved command trajectories with a simulated 3 ms delay per text read | 1.436 s | 0.262 s |
| Scan 12 synthetic Python changes with Ruff, Bandit and detect-secrets | 7.271 s | 2.483 s |

The first fixture had one result and one trajectory per trial, without separate session files.
It needed 140 text reads, down from 280. The second fixture compared the base and edited files
for each trial. Four edits introduced lint findings. Both comparisons returned the same ordered
rows apart from recording times. The scanners ran locally with Ruff 0.17.3, Bandit 1.9.4 and
detect-secrets 1.5.0 with verification disabled. End-to-end time depends on the workload and
available capacity.

## Regression coverage

- Run the Harbor tests in `test_results_rows.py` and `test_quality_parallel.py` to check that
  at most three reads or scans are outstanding, rows retain path order, and an error drains work
  in flight before returning. No partial batch is appended.
- Run the admin tests for `TrustCheckController`, `trust-check-actions` and `study-binding` to
  check the worker selection, review before launch, duplicate prevention and measurement lock.
- Run the `StudyStudio`, `StudioInterview`, `studies` and `studio-launch-history` tests for
  saved revisions, stale reads, restored conversations, access checks and Job identity.
