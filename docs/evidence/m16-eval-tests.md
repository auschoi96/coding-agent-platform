# M16 PR-B: tests for the eval code in CI (2026-11-19)

The `evals/harbor/` custom-code exception was approved "on the condition it was tested" (AGENTS.md, Rules). Until now its known-answer checks
lived in local scratch scripts (`~/.cap-dev/tmp/test-gate-stats.py`, `item8/test-*.py`, `m15/tests/*.py`) that no CI ran and adopters
couldn't see. This PR moves them into the repository and runs them on every change to `evals/harbor/`.

## What's in it
- `evals/harbor/tests/`: 67 pytest cases on synthetic data only (no run files, no tokens).
  - `test_gate.py`:
    - `pass_hat_k`, the paired bootstrap (`paired`), the verdict (`decide`, including the anchors' two bars) and `per_task` (hacked trials
      count as failed);
    - work types (`work_types_of`, `strata`, weighting), `anchors_of`, `token_ratio` and `median_ratio`;
    - `load_profile`, plus every shipped `suites/*.profile.yaml` loads.
  - `test_integrity.py`: the 36 tool-call cases of `integrity.scan` (expected rule and severity each), evidence redaction, verdicts, and
    `source_repo` from `task.toml`.
  - `test_results_signals.py`: `trajectory_signals` on synthetic Claude Code and Codex trajectories (initial context, tool calls, unknown
    tools, command failures, refusals and searches exempt, broken trajectories).
  - `test_quality_review.py`: the reference-patch parser on a shipped task, the test-file rule, finding deltas, and review context
    (flagged step, length cap, secret redaction, record shape).
- `.github/workflows/evals-tests.yml`, on a hosted runner (Ubuntu 24.04, Python 3.12, no workspace access):
  - installs Harbor at the Jobs' pin `c23909f`, with `litellm==1.106.6` pinned alongside, as in `jobs.yml`;
  - runs the AGENTS.md ruff command and pytest.

## What was left out
- The real-trajectory and run-artifact checks of the scratch scripts (`test_signals.py`'s real trajectories, `test-quality.py`'s three
  Colima scenarios). They need real run files, which may carry hostnames, so they stay local.
- The old-vs-new gate comparison in `test_gate_work_types.py`: it compared two gate versions, which no longer applies.

## Checks (local, `~/.cap-dev/.venv-harbor`, Python 3.12 with Harbor at the pin, clean env)
- `pytest evals/harbor/tests`: 67 passed in 2.8 s.
- A planted bug (`STABLE_FAILS = 1` in `gate.py`) turned 3 tests red; restoring it turned them green again.
- `ruff check evals/ --extend-exclude 'evals/kit-tests/tasks/*/*/tests/hidden'` (0.15.0): all checks passed.
