# Evidence: the regression gate, M6 Phase 1 item 3 (2026-11-03)

Item 3 as revised by the Harbor review (`m6-harbor-review.md`) and the design Austin agreed on 2026-11-03:
- **Baseline: automatic.** The last 3 earlier runs in the same slot (suite digest, harness, model service, reasoning effort), skipping runs the
  gate flagged; the Job parameter `baseline_run_ids` overrides it.
- **Usage lag: wait** for the trials' gateway rows before the verdict.
- **Excluded trials: one automatic re-run**, keeping the first attempts.
- **Verdict: both** a paired interval and a "stable task broke" flag. Advisory.

Runs below are on dev with branch `m6-regression-gate` deployed as cap-ci.

## Sandbox failures are `sandbox_failed`, not `unclassified`
Harbor classifies a trial's failure by the exception's class name (`ExceptionInfo.from_exception` records `type(e).__name__`;
`models/trial/error_policy.py` maps names to a `FailureCause`, at the pin `c23909f`).
- **Before.** The one `DeadlineExceeded` on record (`job-459324560228795`, trial `code-from-image__Pn6Zp6Y`, 2026-11-02 21:14 UTC) was a 504 from
  `create_sandbox`, before the sandbox existed (traceback in its `result.json`). Unknown names are `unclassified`.
- **Now** (`cap_harbor/databricks_sandbox.py`):
  - any failure while the sandbox starts is raised as Harbor's `SandboxBuildFailedError`, with the original type in the message;
  - a failed Sandbox API call afterwards (`DatabricksError` or `OSError`) is raised as Harbor's `HealthcheckError`.

  Both are `sandbox_failed`: retried, not graded, reward not valid. Download failures were already Harbor's: the verifier wraps them in
  `DownloadVerifierDirError`, and agent-log downloads are best effort (`trial/trial.py` `_download_role_logs`).
- **Seen in run B below:** a missing image schema surfaced as `SandboxBuildFailedError: Sandbox … did not get ready: NotFound: Schema … not found`,
  recorded as `sandbox_failed`.

## One automatic re-run of excluded trials
- **How Harbor's resume works.** `harbor job resume -p <job> -f <type>` deletes the trial directories with those exception types and runs them
  again (`cli/jobs.py` `resume`). `--max-retries` deletes them too (`trial/queue.py`). Resume also requires the saved `config.json` to equal
  the job's config (`job.py` `_maybe_init_existing_job`).
- **What `harbor_job.py` does.** It picks the trials whose failure Harbor would retry and doesn't treat as a valid reward (sandbox, transient
  provider, unclassified such as a crashed CLI), and copies them to `<run>/excluded/`. Then it resumes once with their types, and only then
  removes the token (the scrub would change `config.json`).
- **Recording both attempts.** `results.py` records both: its `*/*/result.json` glob also finds `excluded/<trial>/result.json`. The
  infrastructure-error rate stays measurable, and Harbor's job `result.json` describes the final trials.
- **Run B** (`98970741493644`, a one-time run as cap-eval: oracle on `suites/regression.yaml` with `--image-schema
  austin_choi_coding_agent_sandbox.cap_no_such_schema`, so the two prebuilt-image tasks can't start):
  - `harbor exit 0`, then "re-running 2 excluded trials (SandboxBuildFailedError)", Harbor's "Removing trial directory with SandboxBuildFailedError",
    `harbor resume exit 0`;
  - the re-runs failed the same way, as they should here;
  - "recorded 6 of 6 trials": 2 passed (`cap/fix-median`, `hello-world`) and 4 `sandbox_failed` (two per prebuilt-image task);
  - the volume holds `2026-11-03__08-51-51/` (Harbor's job) and `excluded/` with the two first attempts;
  - the MLflow run's `attempts_per_task` is 1 (from the job lock, not the 6 rows).

## `results.py` parses Harbor's `TrialResult`
A field that changes in a Harbor upgrade now fails validation instead of landing as NULL. The new writer, run locally on copies of 4 runs,
gives the same values as the rows already in the table for all 30 trials:
- `job-459324560228795`: 10 trials, with the `DeadlineExceeded` and the `coding_fast` failures;
- `job-1092509192831695`: 4 oracle trials with the separate verifier;
- `job-47822441320067`: 12 Claude Code trials;
- `job-584259485153478`: 4 Codex trials with rollout session IDs.

The comparison covers 21 fields (`~/.cap-dev/tmp/test-results-rows.py`). `suite_digest` is computed as before, so old and new rows pair.

## The gate (`evals/harbor/gate.py`, task `gate` after `mlflow_run` in both Jobs)
- **What counts.** Only valid trials: Harbor's `reward_valid`, a reward, and no fallback. The primary model is decided per run, as its most
  common single destination model, so a changed primary model is compared, not dropped. Fallbacks, 400s, 429s and 5xxs are reported
  separately.
- **Statistics.**
  - Per-task pass rates; pass@1 and pass^k (`C(c,k)/C(n,k)`, k = the fewest valid trials of any task).
  - The paired difference with a two-level bootstrap: tasks are resampled, then each task's passes are redrawn at its Jeffreys rate
    `(c + ½)/(n + 1)`, so a task at 5 of 5 still carries sampling noise. That gives a 95% interval centred on the observed difference, clamped
    to ±1, and the MDE at 80% power.
  - Harbor's own pass@k stays on the MLflow run, from `log_run.py`.
- **Verdict.**
  - `regression` if the interval lies below 0, or if a stable task (at least 3 valid baseline trials, all passed) fails a valid trial.
  - `improvement` if the interval lies above 0.
  - Otherwise `no_detectable_change`, or `no_baseline`.
- **Where it goes.** On the run's MLflow run: `gate/*` metrics, the tags `gate.verdict`, `gate.reason` and `gate.baseline_runs`, and
  `gate/report.json`. A regression verdict doesn't fail the Job.
- **Grant.** It needs `SELECT` on `harbor_trial_usage` for cap-eval, added by PR #58 (applied 2026-11-03, plan "1 to add").
- **Local checks** (`~/.cap-dev/tmp/test-gate-stats.py`): pass^k known answers. The saturated 4-task case gives an interval −14.7% to +10.3%
  and an MDE of 18.6 points. Half of 40 tasks dropping to 2 of 5 is detected (−39.7% to −20.6%; MDE 13.7). One failure on a 15-of-15 task
  is flagged, but not on a 14-of-15 task or a 2-of-2 baseline. The checks also cover an improvement, the clamped bounds, determinism per seed,
  and no common tasks.

**Run A** (`cap-harbor-regression` `864456548632620`, Claude Code, `coding_default`, regression suite, 1 attempt, `baseline_run_ids=job-999210110640174`):
- It waited 8 polls, about 16 minutes after the gate started, until all 4 trials' gateway rows had landed.
- Verdict `no_detectable_change`: 4 of 4 against 4 of 4, interval −50.4% to +49.6%, **MDE 86.1 points**.
- 2 model 400s, no fallbacks, primary model `claude-sonnet-5-5`.
- 130,413 tokens and an estimated $0.038 list cost per success.
- All four Job tasks succeeded (`harbor`, `mlflow_run`, `gate`, `rewards`).

**Run B** (above): the automatic baseline was `job-1092509192831695`, the earlier oracle run in the same slot. It compared the 2 valid tasks
(MDE 121 points with one trial each) and listed the 4 excluded attempts by cause. The interval printed as −100.1% to +99.9% before the clamp
was added.

**Run C** (`cap-harbor-codex` `353148186381778`, Codex, `coding_codex`, effort medium, ablation suite, 1 attempt, automatic baseline):
- It waited 10 polls, about 20 minutes, until both trials' gateway rows had landed: the Codex join through rollout UUIDs works for the wait.
- The automatic baseline was the 2 earlier runs in the slot, `job-918683935475747` and `job-651445798918712`, 6 of 6 per task.
- Verdict `no_detectable_change`, interval −82.4% to +42.6%, MDE 88.5 points; no stable task broke (each candidate task passed 1 of 1).
- 381,553 tokens per success, no 4xx or 5xx.
- **Repaired with the final code** (repair `437886752378973`, gate only, about four hours later):
  - same verdict and interval;
  - `primary_model` `gpt-6-1-sol` for the candidate and the baseline;
  - estimated cost per success **$0.141, up from $0.117** at the first gate.

  The day's billing keeps landing after the usage rows do, so the cost at gate time is a lower bound. Re-running the gate task updates it.

## Request tags work
- **The header.** `Databricks-Ai-Gateway-Request-Tags` takes a single-line JSON object. `ug` sends it from `AI_GATEWAY_REQUEST_TAGS` for every
  harness (`databricks/unity-gateway` `src/ucode/agents/request_tags.py`, header name in `constants.py`).
- **The test.** One `coding_fast` call as the developer at 2026-11-03T08:31:56Z, with `{"cap.test":"request-tags-1793694716","harbor.run":"probe-1793694716"}`,
  came back as a usage row (`claude-haiku-5-5`, 200) whose `request_tags` is exactly that JSON. So M1's empty `request_tags` were empty
  because nothing sent the header.
- **Not wired into trials.** Per-trial attribution keeps the `client_session_id` join, which every joined trial matches. The requester
  (cap-eval) already marks eval traffic. A developer fleet could use `AI_GATEWAY_REQUEST_TAGS` for team tags (not set up).

## Limits
- **Large MDE.** With 4 + 2 tasks it is 86 to 121 points at 1 attempt (about 19 at 5 attempts against a 15-trial baseline, saturated), so only the stable-task flag can
  fire on the regression suite. Item 4 sets 5 trials per task, and item 6 adds 20 or more tasks.
- **Waiting.** A trial whose requests never reach the gateway (6 early Codex trials, 2026-11-02, `m6-results-table.md`) keeps the gate waiting until its
  45-minute deadline. The trial is then reported in `gate/trials_without_gateway_rows`.
- **Cost.** It needs billing, which lags longer than usage. When any trial has no cost yet, the gate omits `est_list_cost_per_success`. Even
  when every trial has one, it is a lower bound until the day's billing is complete (run C: $0.117, then $0.141). Repair the gate task later
  for the settled figure.
- **Advisory only.** Blocking needs the false-positive rate on 5 or more baseline runs (plan).
