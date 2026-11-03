# Evidence: Harbor review against the eval plan, and vendor telemetry off (2026-11-03)

A read-only review of Harbor at the pin `c23909f` (0.25.0) and upstream `main` `f6cf2e2` (7 commits ahead), against the plan's eval design and
M6. A background agent did the review; the points below marked "checked" were re-read in the pinned source by the main session. The review's
recommendations are folded into `docs/plan.md` (M6 items 2 to 4, 6, 8 and 10, the outcome classes, gaps 47 to 49 and 51).

## Vendor telemetry (fixed in this change)
- **Harbor** (checked, `src/harbor/telemetry.py`). Unless `HARBOR_TELEMETRY` is `0`/`false`/`no`/`off`/`disabled` (`_telemetry_disabled`,
  L479-480), every job hands a `harbor.job_finished` event to a detached sender for `https://us.i.posthog.com/i/v0/e/` (`_capture`, L411-436).
  - The event (`JobFinishedTelemetryV1`) includes agent names, **model names** (for us the full service names, catalog included), dataset
    refs, trial and error counts, exception types and token totals.
  - The host and project key are constants, so the endpoint can't be redirected.
  - Whether earlier eval runs actually delivered events from serverless was not checked.
- **Codex** (checked, `config_toml.rs` at `rust-v0.166.0`). `analytics.enabled = false` "disables OpenAI analytics across Codex product
  surfaces"; when unset, "the default depends on the client". `feedback.enabled` controls feedback uploads. The kit set neither.
- **Claude Code** in trials already runs under the standard tier, which sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

Austin's rule (2026-11-03): "anything like this should be going to mlflow databricks". So:
- `harbor_job.py` sets `HARBOR_TELEMETRY=0`.
- `evals/harbor/codex/config.toml` sets `[analytics] enabled = false` and `[feedback] enabled = false`.
- A new last task in both Jobs, `log_run.py`, logs each Harbor job as one MLflow run in `cap-evals`:
  - params: the variant, plus suite and policy digests and the kit commit;
  - metrics: trials, passed, failed, excluded, errored, pass rate, mean reward, tokens, duration, and Harbor's pass@k per dataset;
  - tags: Harbor version and commit, exception types;
  - artifacts: Harbor's job `config.json`, `lock.json` and `result.json`.

**Verification** (branch deployed to dev as cap-ci, regression suite, one attempt):
- `87417235347621` (Claude Code) and `584259485153478` (Codex): 4 of 4 passed in each.
- Each logged one MLflow run with the params, tags and three artifacts above (runs `7e97f335…`, `6895d439…`).
- The Codex trial's saved config shows `analytics` and `feedback` disabled, and no token.
- pass@k metrics need more than one attempt per task, so this run had none.
- Changing the Codex base config changes the Codex `policy_digest`. Rows before and after this change are different variants by that column.

## Review findings (folded into the plan)
| Finding | Status |
|---|---|
| Harbor's pass@k is the unbiased estimator (`utils/pass_at_k.py`); k is limited to {2, 4, 8, ...} and {5, 10, ...} up to the attempts, so 3 attempts give pass@2 only; there is no pass^k in core | Review; plan item 4 now says 5 trials per task |
| Harbor's mean reward counts a trial without a verifier result as 0 | Review; the gate excludes infrastructure errors first |
| `NonZeroAgentExitCodeError` is `unclassified` with `reward_valid=false` | Checked (`models/trial/error_policy.py`); Austin chose to follow Harbor: a crashed CLI is excluded and re-run |
| Our provider raises plain `RuntimeError` (8 sites), which Harbor classifies `unclassified`, not `sandbox_failed` | Review; plan item 3 |
| `--max-retries` deletes a failed attempt's trial directory before retrying (`trial/queue.py:222`); `job resume --filter-error-type` and `--diff` re-run without losing it | Review; plan item 3 |
| Separate verifier mode (`[verifier] environment_mode = "separate"`) is Harbor's default for new tasks; the kit task fails `harbor lint` on `shared-verifier` | Review (lint run locally); plan item 2 |
| `harbor job regrade` re-scores recorded runs without re-running agents (needs separate mode) | Review; plan item 10 |
| `harbor analyze`/`check` take the evaluator's environment from a built-in enum, so they can't run on our provider | Review; gap 51 |
| RewardKit trajectory criteria check tool use and turns on ATIF, for both harnesses | Review; plan item 8 |
| `TrialResult` and the job/trial lock files hold most of what `results.py` re-derives | Review; follow-up in plan item 3 |
| Task `cpus`/`memory_mb` are silently ignored on our provider; SDK 0.160.0 still has no network or resource fields but adds sandbox file upload/download | Review; gaps 48 and 49, custom-code register |
| `harbor tasks init` and the bundled `create-task` skill (Apache-2.0) | Review; plan item 6 |
| Upstream `main` changes none of the files our provider and agents depend on | Review; upgrade not urgent |

Not verified by anyone: separate verifier mode on our provider, trajectory visibility in a separate verifier, RewardKit's model calls
through the gateway, Harbor's OTel export into the Databricks endpoint.
