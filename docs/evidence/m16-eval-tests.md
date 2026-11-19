# M16 PR-B: tests for the eval code in CI (2026-11-19)

The `evals/harbor/` custom-code exception was approved "on the condition it was tested" (AGENTS.md, Rules). Until now its known-answer checks
lived in local scratch scripts (`~/.cap-dev/tmp/test-gate-stats.py`, `item8/test-*.py`, `m15/tests/*.py`, `online-evals/test-session-review.py`)
that no CI ran and adopters couldn't see. This PR moves them into the repository and runs them on every change under `evals/`.

**In one sentence:** pytest now covers the gate's statistics and verdict rules, the integrity rules, the trial-row mapping and re-run
selection, the token scrub, and the online review's rules and transcripts; the Sandbox provider, the MLflow and trace tasks, the deploy
wait and every Spark `main()` are covered only by oracle runs on Databricks, not by these tests.

## What's in it
- `evals/harbor/tests/`: 82 pytest cases on synthetic data only (no run files, no tokens).
  - `test_gate.py`:
    - `pass_hat_k`, the paired bootstrap (`paired`), the verdict (`decide`, including the anchors' two bars) and `per_task` (hacked trials
      count as failed);
    - work types (`work_types_of`, `strata`, weighting), `anchors_of`, `token_ratio`, `median_ratio`, the token verdict (`decide_tokens`)
      and the baseline choice (`pick_baseline`: flagged runs skipped, an accepted run starts a new baseline);
    - `load_profile`, plus every shipped `suites/*.profile.yaml` loads.
  - `test_integrity.py`: 41 tool-call cases for `integrity.scan`, each with its expected rule and severity, including `sql_write` on a SQL
    MCP tool. It also covers evidence redaction, verdicts, and `source_repo` from `task.toml`.
  - `test_results_signals.py`: `trajectory_signals` on synthetic Claude Code and Codex trajectories (initial context, tool calls, unknown
    tools, command failures, refusals and searches exempt, broken trajectories).
  - `test_results_rows.py`: `results.trial_rows` on a run directory written with Harbor's own `TrialResult` model, including an
    `excluded/` attempt. It checks the suite digest, the variant and the tokens, the skills from `lock.json`, and the Codex MCP servers from
    the config kwarg. It also checks how each exception is classified:
    - a pass;
    - an agent timeout (graded and valid);
    - a verifier with no reward (not valid, not re-run);
    - a Sandbox failure (not valid, re-run, message cut to 2,000 characters).

    The file also tests `harbor_job.to_rerun` (only retryable, invalid trials) and `harbor_job.scrub` (every copy of the token in every
    file, links not followed).
  - `test_quality_review.py`: the reference-patch parser on a shipped task, the test-file rule, finding deltas, and review context
    (flagged step, length cap, secret redaction, record shape).
  - `test_session_review.py`: the online review Job's flag rules, its seeded pick (flagged first, a stable sample, already-reviewed
    sessions skipped), the transcript (ordered, cut, token redacted, head and tail of long sessions) and the record.
- `.github/workflows/evals-tests.yml`, on a hosted runner (Ubuntu 24.04, Python 3.12, no workspace access), on changes under `evals/`
  (ruff lints all of it):
  - installs Harbor at the Jobs' pin `c23909f`, with `litellm==1.106.6` and `databricks-sdk==0.168.0` pinned alongside, as in `jobs.yml`;
  - runs the AGENTS.md ruff command and pytest.

## Not covered
- **No tests here.** These are proved only by oracle runs on Databricks:
  - `databricks_sandbox.py`, the Sandbox provider;
  - `log_run.py` and `log_rewards.py`, the MLflow and trace tasks;
  - `wait_for_deploy.py`;
  - `build_wheel.py`;
  - every Spark `main()`, including the result writer `results.append`, `gate.main`'s baseline query and the review Jobs' table reads.
- **Left in the scratch scripts.** The real-trajectory and run-artifact checks (`test_signals.py`'s real trajectories, `test-quality.py`'s
  three Colima scenarios) need real run files, which may carry hostnames. The old-vs-new comparison in `test_gate_work_types.py` compared
  two gate versions and no longer applies. The token backtest in `test_gate_tokens.py` reads a local export of the results table.
- `paired`, `decide` and `token_ratio` are tested as they are today. M16 PR-J replaces them, and its tests replace theirs.

## Checks (local, a fresh venv with the workflow's exact pins, clean env)
- `pytest evals/harbor/tests`: 82 passed in 5 s.
- Planted bugs:
  - `per_task` counting hacked trials as passed: 1 test failed;
  - `scan_call` grading `grader_access` as suspicious instead of hack: 7 tests failed;
  - `gate.STABLE_FAILS = 1` (in the first commit): 3 tests failed.

  Restoring each one turned the tests green again.
- `ruff check evals/ --extend-exclude 'evals/kit-tests/tasks/*/*/tests/hidden'` (0.15.0): all checks passed.
