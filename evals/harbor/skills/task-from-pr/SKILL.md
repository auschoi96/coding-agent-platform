---
name: task-from-pr
description: Turn merged pull requests from your own repository into Harbor eval tasks for the kit's regression suite. Use when asked to
  make eval tasks from a repo's history, from specific merged PRs, or to grow the customer suite. Each task gives the agent the repo at
  the PR's base commit with an issue-style instruction (bug fixes) or a specification (feature work and refactors), grades it with the
  PR's own tests in a separate verifier, and is checked with the oracle (the PR's diff) and the null agent before it counts.
---

# Make eval tasks from merged pull requests

A good regression task is a real change your team already made and reviewed: the repository just before the pull request, a
description of the problem, and the pull request's tests as the grader. This skill builds one task per pull request from the template in
`evals/harbor/task-template/from-pr/`. It adapts Harbor's own `create-task` skill (harbor-framework/harbor, `skills/create-task`,
Apache-2.0) to the kit's choices: a separate verifier sandbox, no git history for the agent, and oracle and null checks on Databricks.

Work in a scratch clone of the source repository, never in the eval repository's working tree. Don't commit or push anything.

## Inputs to collect first
- The source repository: URL or local clone, its license (SPDX id), and whether it is public. A private repository changes step 4.
- The test command for one test file or module (for example `python3 -m unittest -q tests.test_more`, `python3 -m pytest -q tests/test_x.py`)
  and the system packages the code and tests need on Ubuntu 24.04 (`python3`, `nodejs`, …). Tasks must build on plain `ubuntu:24.04`,
  in a single stage, with no long-running services and no nested containers (Databricks Sandbox limits).
- The pull requests, or permission to pick them (step 1).
- Where tasks go: `evals/harbor/tasks/<repo>/pr-<number>/`, plus a suite file in `evals/harbor/suites/`.

## Step 1: Pick pull requests
Keep a pull request only if all of these hold:
- It was merged, and it is one of three kinds: a **bug fix**, **feature work** (new behavior), or a **refactor** whose tests pin the new
  structure (they import a moved module or call a renamed function, so they fail before the change). Typing-only, docs-only and
  dependency-bump pull requests make no task, and nor does a refactor whose tests pass before and after it.
- It changes library or application code **and** adds or changes tests that exercise that change.
- The non-test diff is small enough to review (roughly under 100 changed lines) and adds no new dependency.
- Its tests are deterministic and need no network, credentials, GPUs or services.
- The behavior can be described without quoting the tests: if a test checks an exact exception type or return value, that belongs in
  the instruction as part of the expected behavior.

## Step 2: Resolve the commits
- `MERGE_SHA`: the pull request's merge commit (GitHub's `merge_commit_sha`; for squash or rebase merges, the commit on the default branch).
- `BASE_SHA`: `git rev-parse MERGE_SHA^1`, the default branch just before the merge.
- The changed files: `git diff --name-status BASE_SHA MERGE_SHA`. Split them into test files, code files, and everything else (changelogs,
  docs). Only code files go in the oracle; only test files go in the verifier.

## Step 3: Check it in the scratch clone before writing anything
1. `git worktree add /tmp/base BASE_SHA`, copy in the pull request's test files (`git show MERGE_SHA:<path> > /tmp/base/<path>`), and run
   the test command on them: it **must fail**. If nothing fails, the tests don't capture the change: drop the pull request.
2. Apply the code diff (`git diff BASE_SHA MERGE_SHA -- <code files> | git -C /tmp/base apply`) and run the same command: it **must
   pass**. If tests unrelated to the pull request fail at the base, narrow the test command to the test classes or functions the pull
   request touched, and note that in the README.
3. Use the language version the task image will have (Ubuntu 24.04: Python 3.12, for example) when you can.

## Step 4: Write the task from the template
Copy `evals/harbor/task-template/from-pr/` to `evals/harbor/tasks/<repo>/pr-<number>/` and replace every `{{...}}`:
- **`instruction.md`:** never a diff. Never mention the pull request, its title, test names, test files or how to implement it. End with
  "The repository is in /app." By kind:
  - **bug fix:** an issue. Say what call or command, with what input, gives what wrong result or error, and what it should do instead.
    Start from the linked issue if there is one, but rewrite it.
  - **feature work:** a specification. Name the new public functions, classes, options or commands the tests call, with their
    signatures, behavior and errors, as a design note would; not how to build them.
  - **refactor:** the target structure (what moves where, the new names, what stays importable from where) and that behavior must not
    change.
  - **Required — `## Interface` section (refuse to finish with any item missing):** diff the pull request's hidden test files against
    `BASE_SHA` and list every name and string literal the hidden tests assert that the base commit does not define (public functions,
    classes, constants, monkeypatched helper names, signatures, return shapes, CLI flags, JSON keys, step or field names, and exact
    error or status message strings). Put every one of them into an `## Interface` section in `instruction.md` written like a ticket's
    specification: state the interface, never the implementation (no code, no algorithm, no lines from the pull request's diff). Refuse
    to finish the task if any new name or asserted string literal from the hidden tests is missing from `instruction.md`.
- **`environment/Dockerfile`:** the archive at `BASE_SHA` and the system packages. For a public GitHub repository the archive URL is
  `https://codeload.github.com/<org>/<repo>/tar.gz/<BASE_SHA>`. For a private repository don't put credentials in the task: either
  build a prebuilt image per base commit and set `[environment] docker_image` (the kit's `sandbox-image` pipeline derives the
  `-sandbox` copy), or put `git archive BASE_SHA` output under `environment/` and `COPY` it, as `docs/customer-tasks.md` describes.
- **`tests/hidden/`:** delete `.gitkeep`; write the pull request's version of each changed test file at its repository path
  (`git show MERGE_SHA:tests/test_x.py > tests/hidden/tests/test_x.py`).
- **`tests/test.sh`** holds the task's settings only: `{{LANGUAGE}}`, `{{TEST_RUNNER}}` (`unittest` or `pytest`), `{{TESTS}}` (the
  hidden test modules: unittest names such as `tests.test_x`, or pytest paths such as `tests/test_x.py`) and `{{IMPORT_ROOTS}}` (`.`, or
  `src` for a src layout). Leave `tests/verify.sh` and `tests/run_tests.py` exactly as the template has them: they're the same in every
  task, and a known-answer test fails a task whose copies differ.
- **Integrity check (keep it).** Before the tests run, `tests/verify.sh` compares `/app` with `/opt/cap-base.sha256`, which the
  Dockerfile writes, and scores 0 (`integrity` 0) when the agent changed a non-test file in a directory of `tests/hidden/` (helpers, data,
  `__init__.py`) or one of the language's setup files anywhere (for Python, a `conftest.py`, `sitecustomize.py`, `usercustomize.py` or
  `.pth` file). Replace `{{LANGUAGE}}` there with the task's language; it picks the rules. So any such file the pull request
  changed belongs in `tests/hidden/` with the tests, not in the oracle's diff, or the oracle fails the check. A prebuilt image must
  contain `/opt/cap-base.sha256` and the base copy `/opt/cap-base` too, written the way the template's Dockerfile does them; the
  verifier also saves the changed files from that copy for the eval Jobs' quality task.
- **How a pass is decided.** `tests/run_tests.py` imports the interpreter's own test runner first, then puts the repository's import
  roots on `sys.path` after the standard library and before site-packages, runs the hidden tests under `python3 -I` and records each
  test's outcome. A pass needs every test id in `tests/expected_tests.json` reported passed and no test failed; the exit code doesn't
  count. So an added module can't stand in for the standard library, unittest, or pytest and what it loads when imported (the real
  one loads); a runner the image lacks and `/app` provides scores `integrity` 0, a runner the image has but can't import scores 0,
  and code that exits before the tests run scores 0. The repository's
  own packages win over installed ones, so a `tests` package or a copy of the package in the image's site-packages doesn't matter. A
  repository whose own top-level module is named like a standard one (`secrets.py`) can't be graded this way: its oracle run reports
  it, and the task isn't made.
- **`tests/expected_tests.json`:** `{"tests": [...]}`, the ids that pass with the oracle. Record them in step 6.
- **`solution/solve.sh`:** the code diff only (`git diff BASE_SHA MERGE_SHA -- <code files>`), pasted between the `PATCH` markers.
- **`task.toml`:** the name (`<org>/<repo>-pr<number>`), a one-line description, keywords, difficulty, the `kind` (`bug-fix`,
  `feature` or `refactor`; the kit-admin skill's eval setup maps it to the suite profile's work types), and the provenance fields in `[metadata]`
  (repository, pull request URL, both commits, license).
- **Another language than Python:** put its runtime and package manager in the Dockerfile's packages and its name in `{{LANGUAGE}}`. The template has integrity rules for `python` (the agent may change `test_*.py` and
  `*_test.py`, not `conftest.py`, `sitecustomize.py`, `usercustomize.py` or `.pth` files) and for `javascript` or `typescript` (it may
  change `*.test.*` and `*.spec.*`, not `jest.config.*`, `vitest.config.*`, `vitest.workspace.*`, `.mocharc*`, `babel.config.*`,
  `.babelrc*`, `tsconfig*.json`, `package.json` or a lockfile). Any other language stops the verifier with "no integrity rules": add its two lists to the template's `case`, with known
  answers in `evals/harbor/tests/test_from_pr_verifier.py`, before making its tasks, not in one task's copy. JavaScript and TypeScript
  have integrity rules but no runner in `run_tests.py` yet, so their tasks stop with "no test runner" until one is added there, with
  known answers. The eval Jobs' quality task lints Python only (ruff, Bandit); other languages get its scope and secret checks.
- **`README.md`:** fill it in; the oracle and nop results come in step 6.

## Step 5: Lint
Run `HARBOR_TELEMETRY=0 harbor lint evals/harbor/tasks/<repo>/pr-<number>` and fix every finding. The verifier must not install or
download anything at run time, and the agent's image must not contain the hidden tests.

## Step 6: Prove it measures something (on Databricks)
List the tasks in the suite file (`tasks:` entries with `path: tasks/<repo>/pr-<number>`), deploy, and run the eval Job:
- **Record the expected ids:** `databricks bundle run cap_harbor_regression -t kit --params suite=suites/<suite>.yaml,agent=oracle,attempts=1`
  (in the cap-ci terminal, with the environment's values loaded: quickstart step 3).
  Without `tests/expected_tests.json` each task scores 0, but its verifier writes `verifier/test-results.json` in the run's trial
  folder (the `harbor_runs` volume). Copy the ids whose outcome is `passed` into `tests/expected_tests.json`. Every hidden test must
  pass with the oracle; if one fails or errors, fix the task (a test the pull request didn't fix doesn't belong in `tests/hidden/`).
- **Prove it:** deploy again and run the oracle: every task must score 1. Then `agent=nop`: every task must score 0, which shows the
  pull request's new or changed tests fail without its change.

A task that fails either check measures nothing: fix it or drop it. Record both results in its README, and read the transcript of
the first real agent run on each new task before trusting its results.
