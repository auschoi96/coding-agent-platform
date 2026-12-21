# Measurement progress and Sandbox retries

Studio reads the signed-in caller’s launch history for the locked study. The server checks the
workspace Job, its execution identity, the recorded run parameters and the approved parameter hash
before requesting detailed measurement activity. That hash includes the full calibrated suite digest.
The browser and study agent receive the setup names, phase, workload, timing and bounded counts.
Neither receives raw job output, individual trial IDs, model responses or exception text from this path.

## What counts

- A round is one attempt per case on one setup. Harbor reports a process exit before deciding
  whether to retry excluded attempts. The retry updates the same segment. A process exit cannot
  establish a valid reward or a successful tool call.
- After an automatic retry, the runner can report a positive count of attempts that still qualify
  for exclusion. Missing counts leave recovery unknown. A Sandbox setup failure is a gap in coverage.
- One signed-in aggregate query groups model activity by the exact setup tags. Delayed or unavailable
  activity leaves the Job status visible. Results require successful execution and matching rows
  for all planned setups. Eligibility and the final verdict remain separate.
- A saved measurement can be reopened during submission, trials or scoring. Hidden Studio views and
  background browser tabs pause progress checks. Refreshing reads status only.

## Reproduction

1. Run the admin tests for `studio-launch-history`, `StudyReadoutPanel`, `TrustCheckController`,
   `Step9LaunchPanel`, `App.studio-guide.production-mount` and the assistant’s `study-tools`.
   These exercise the real route and a mounted production UI with simulated Job and warehouse
   responses, including missing history, mismatched digests, a delayed candidate and denied access.
2. Run `tests/harbor/test_native_study.py` and `tests/harbor/test_resume_guard.py`. The discovery
   fixture reproduces a successful initialization followed by an HTTP 204 acknowledgement to
   `notifications/initialized`. Only that notification accepts 202 or 204. The two JSON-RPC
   responses still require 200, the expected IDs and the full required tool set.
3. A transient connection loss or a 502, 503 or 504 without a server-directed backoff allows one
   fresh discovery handshake inside the existing timeout. Denials, malformed responses, missing
   tools and rate limits receive no extra discovery attempt. Discovery never invokes a tool.

## Trial access

For an isolated Ontology comparison the broker takes the access target from the approved
study lock and rechecks it on confirmation. Only a digest of the normalized domain display
name or the explicit tools-only setting goes to Jobs. A separate temporary Sandbox uses
the trial identity before each check and measurement. It lists the tools and, for a named
domain, invokes only `ontology_list_domains`. It scans up to eight pages of 100 entries.
Ambiguous names, incomplete pagination and unavailable evidence prevent the run from starting
model work. The access check never searches content, edits permissions or adds tools to a control.

The model-free access tests in `test_ontology_access.py` and `test_native_study.py` cover the
Job binding, Sandbox lifecycle, strict pagination, fixed responses, cleanup and cancellation
before any model work. The admin `study-binding` tests cover the signed review, dispatch and
domain changes. The readout projects only a fixed setup failure category when every recorded
attempt failed before agent execution and the gate is incomplete. Mixed records and missing
evidence cannot produce a specific diagnosis.

The tests use synthetic responses. Discovery under a developer identity cannot establish the
trial identity’s access or prove that a measured agent used a tool. The running Job retains its
original code. A change to the runner affects future launches.
