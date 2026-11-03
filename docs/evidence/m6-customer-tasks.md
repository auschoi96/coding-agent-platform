# Evidence: the customer-task path, M6 Phase 1 item 6 (2026-11-03)

Item 6 builds the path a customer uses to turn their own merged pull requests into eval tasks, and proves it on a public stand-in.
- **Stand-in.** Austin had no source repository: "just grab a dummy synthetic one that's public… we should expect the customer to provide this". He then named `github.com/more-itertools/more-itertools` (MIT) as the stand-in. That covers running its unittest suite on the laptop for the pre-checks, which auto mode blocked until he named the repository.
- **Why this repository:** pure Python, no dependencies, standard-library `unittest`. Task images need only `python3` and git, and the verifier needs no pip or network. It also has about 100 merged fix pull requests, most with tests.

## What was built
- **`evals/harbor/task-template/from-pr/`:** `harbor task init`'s layout adapted to the kit.
  - **Agent side.** The agent gets the repository at the pull request's base commit, from a source archive with no history (one fresh commit, `safe.directory` set for the non-root sandbox user).
  - **Verifier side.** It runs in a separate sandbox (`environment_mode = "separate"`, `artifacts = ["/app"]`). `tests/hidden/` holds the pull request's versions of the test files it changed; `test.sh` copies them over the agent's `/app` and runs them in full.
  - **Oracle.** `solve.sh` applies the pull request's code diff.
- **`evals/harbor/skills/task-from-pr/SKILL.md`:** the eval-creation skill, an adaptation of Harbor's bundled `create-task` skill (Apache-2.0). It covers:
  - which pull requests qualify;
  - resolving the commits;
  - a pre-check in a scratch clone (the PR's tests fail at the base and pass with its diff);
  - writing the task, with issue-style instructions that don't leak the tests or the fix;
  - lint;
  - oracle and nop on Databricks.
- **`docs/customer-tasks.md`:** the how-to for customers, including private repositories (a snapshot in the task, or a prebuilt image per base commit, never credentials in a task) and the known limits.
- **`evals/harbor/tasks/more-itertools/pr-<N>/` (21 tasks) and `evals/harbor/suites/customer.yaml`.**

## How the 21 tasks were made
- **Candidates.** Of the last 136 merged pull requests, 23 looked like fixes and changed both code and tests. #1288 had no test changes.
- **Pilot.** #1342 was built by hand from the template and checked on Databricks first: oracle 1.0, nop 0.0 (precheck run `184742922689969`).
- **Pre-check.** The other 21 were pre-checked mechanically with Python 3.12 unittest: at the base commit with the PR's test files, then with its code diff. **#1126 was dropped**, because its new tests already pass at the base. The other 20 failed at the base and passed with the diff.
- **Instructions.** Written by hand from each pull request, its issue and its tests (`~/.cap-dev/tmp/item6/instructions.json`). They name the function, the input, the wrong result and the expected behavior, including any exception type or message the tests assert. They never mention the pull request, the tests or the fix.
- **Generation.** The files were generated from the template (`~/.cap-dev/tmp/item6/make_task.py`, not kit code).
- **Re-check from the task files.** Every one of the 21 tasks, as written, failed with its hidden tests alone and passed with the patch taken from its own `solve.sh` (`verify_tasks.py`).
- **Lint.** `harbor lint tasks/more-itertools/pr-*` is clean.
- **Parallel agents.** The plan was to have three agents follow the skill in parallel, as a test of the skill itself. Auto mode blocked them for this session, so that test is still open.

## Oracle and nop on Databricks (all 21 tasks)
One-time runs as `cap-eval`, using this branch's `evals/harbor` uploaded to `/Workspace/Shared/cap-scratch-item6/` and no results table: nop in run `867095538951662`, oracle in run `642788993155467`. The oracle was re-run on its own: in the first run its Harbor task failed before any trial with `PermissionError` on its own `/tmp/harbor-jobs/…` directory, while the nop task in the same run kept going. That is most likely two Harbor tasks sharing one serverless host, a problem of the one-time submit only.

| Agent | Run | Harbor job (UTC) | Trials | Reward | Errors, retries |
|---|---|---|---|---|---|
| nop | `867095538951662` (task `harbor_nop`) | 22:09:33 to 22:16:37 | 21 | 0.0 on all 21 | 0, 0 |
| oracle | `642788993155467` | 22:16:01 to 22:23:02 | 21 | 1.0 on all 21 | 0, 0 |

Every task scores 1 with its own patch and 0 with nothing done, so each one measures its change. No trial was excluded or re-run
(there is no `excluded/` folder). With `n_concurrent` 4, each pass over the 21 tasks took about 7 minutes. The results are in
`/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs/precheck-<run>-<agent>/`, and each task's README records them.

## Known limits
- **Contamination.** Public pull requests from 2025 and 2026 may be in a model's training data, so stand-in scores can overstate what a model does on unseen code.
- **Egress.** Sandboxes don't restrict network egress (gap 48), so an agent could fetch the upstream fix. The integrity checks (item 8) are meant to catch that.
- **First agent run.** No real agent has run on these tasks yet. The first run's transcripts should be read before the suite counts as a baseline.
