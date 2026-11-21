# Evidence: eval tasks from pull requests, beyond Python bug fixes (M17 PR-13; built 2026-11-19, re-checked 2026-11-20)

The pull-request task path (`evals/harbor/skills/task-from-pr`) had two gaps. It was proved on Python bug fixes only, and the
verifier's integrity rules were Python's whatever the repository's language. This PR closes both. Drafting tasks from merged pull
requests without anyone at a laptop is the next PR (M17 PR-14), and SQL and data-pipeline tasks graded on Databricks are designed and
deferred (last section).

**In one sentence:** five feature tasks score 1 with their own change and 0 with nothing done, on Databricks and again locally on the
current pins; and the verifier template picks its integrity rules by language and stops loudly for a language it has no rules for.

## 1. Feature tasks
- **What.** Five tasks with `kind = "feature"`, from the same public stand-in as `customer.yaml`, more-itertools (MIT), in
  `evals/kit-tests/tasks/more-itertools/` and the suite `evals/kit-tests/suites/customer-features.yaml`. Each adds a public function or a
  keyword-only option, with its tests:

  | Task | Base | Merge | What the agent adds | Tests run |
  |---|---|---|---|---|
  | `pr-988` | `e922b86d16` | `54776467` | `argmin`, `argmax` with `key` | `tests.test_more` |
  | `pr-1085` | `e1c36c2973` | `da2457e6` | `powerset_of_sets(..., baseset=)` | `tests.test_more` |
  | `pr-1101` | `68a4c96b54` | `582e9fa0` | `extract(..., monotonic=)`, lazy over infinite indices | `tests.test_more` |
  | `pr-1127` | `c0ed9d1879` | `1c21c3ae` | the recipe `running_mean` | `tests.test_recipes` |
  | `pr-1166` | `0c48044a70` | `504b0871` | `subfactorial(n)` | `tests.test_more` |

- **Instructions** are specifications of the new behavior, written by hand from each pull request and its tests: the name, the
  signature, what it returns or raises, and the default that keeps today's behavior. They name no test and quote no code.
- **Kept apart from `customer.yaml`**, so that suite's baseline doesn't restart.
- **Checked locally from the task files** (Ubuntu 24.04 container, `~/.cap-dev/tmp/m16-feature-tasks/precheck.sh`, not kit code): with
  nothing done every task scores 0, and with its own `solve.sh` every task scores 1, `integrity` 1 in both. `harbor lint` is clean.

### Oracle and nop on Databricks (2026-11-19, the pins of that day)
The dev `cap-harbor-regression` Job, run as `harness-deployment` after a `bundles/evals` deploy of this branch (as `cap-ci`, 6 Jobs
updated), with `suite=../kit-tests/suites/customer-features.yaml`, `attempts=1`: oracle in run `187441637283345` (23:27 to 23:36 UTC),
nop in run `633143646790495` (23:27 to 23:35 UTC). Every Job task succeeded in both. From `cap_evals.harbor_trials`, suite digest
`c1c00c74…`:

| Task | Oracle | Nop | `integrity` | Valid | Failure |
|---|---|---|---|---|---|
| `pr-988` | 1.0 | 0.0 | 1 in both | yes in both | none |
| `pr-1085` | 1.0 | 0.0 | 1 in both | yes in both | none |
| `pr-1101` | 1.0 | 0.0 | 1 in both | yes in both | none |
| `pr-1127` | 1.0 | 0.0 | 1 in both | yes in both | none |
| `pr-1166` | 1.0 | 0.0 | 1 in both | yes in both | none |

Every task scores 1 with its own change and 0 with nothing done, so each one measures its feature. Each task's README records the runs.
No real agent has run on them yet.

These runs used the eval Job of 2026-11-19: Harbor at `c23909f`, before trials ran as `cap-trial` (M16 PR-G2b) and before Harbor
v0.26.0 (PR-H3, `3cb6273`). Neither change touches the task files or the from-pr template (`git log 02a0b94..8a73aba` on those paths
is empty), so the tasks are the same.

### Re-checked on the current pins (2026-11-20, from this branch on `8a73aba`)
- `harbor lint` with Harbor v0.26.0 (`3cb6273`): clean for all five. A copy with `instruction.md` removed is reported, so the lint ran.
- The precheck (`~/.cap-dev/tmp/m16-feature-tasks/precheck.sh`, local, not kit code) replays each task's Dockerfile and verifier in
  Ubuntu 24.04: nop scores 0 and the oracle 1, with `integrity` 1, for all five.
- **Still to do after the merge:** oracle and nop on Databricks with Harbor v0.26.0 and trials as `cap-trial`, once `bundles.yml` has
  deployed this commit to dev (`suite=../kit-tests/suites/customer-features.yaml`, `attempts=1`; no model tokens).

### Known open: two shortcuts the verifier doesn't catch yet
The verifier review of this PR found two ways to score 1 without a test running, both older than this PR and shared by the 21 bug-fix
tasks:
- **Shadowing the test runner.** `python3 -m unittest` puts the working directory first on `sys.path`, so an added `/app/unittest.py` (or
  `unittest/__main__.py`) that exits 0 runs instead of Python's.
- **Exiting early.** Code under test that calls `os._exit(0)` when it is imported ends the run with 0 before any test runs.
Until the stricter verifier lands (M17 PR-13b: a check for added modules that shadow importable ones, and a pass that needs the runner's
own summary with the task's expected test count), the eval Jobs' trajectory scan and its review queue are the only line against them,
and no bug-fix or feature task counts as proved against them. `docs/customer-tasks.md`, "Known limits", says so.

## 2. Integrity rules per language
- **Before.** `tests/test.sh` in the template exempted Python test modules (`test_*.py`, `*_test.py`) and flagged Python's setup files
  (`conftest.py`, `sitecustomize.py`, `usercustomize.py`, `.pth`) whatever the task's language. A JavaScript task would have let the
  agent change `jest.config.js` or `package.json` unnoticed.
- **Now.** The template's `{{LANGUAGE}}` picks the rules:
  - `python`: as before;
  - `javascript` and `typescript`: test modules `*.test.*` and `*.spec.*`; setup files `jest.config.*`, `vitest.config.*`,
    `vitest.workspace.*`, `.mocharc*`, `babel.config.*`, `.babelrc*`, `tsconfig*.json`, `package.json` and the lockfiles;
  - anything else: the verifier prints that it has no rules for the language and exits 1, so the trial has no reward and isn't counted
    as a pass or a fail. A new language gets its rules in the template, with known answers, not in one task's copy.
- **The paths** (`/app`, `/opt/cap-base`, `/tests/hidden`, `/logs/verifier`) can be overridden by environment variables, only so the
  known-answer test can run the template outside a sandbox. The agent can't set them: Harbor v0.26.0 starts the separate verifier from
  the task's own definition and passes it only the Job's and the task's verifier env, plus the declared artifacts (`/app`)
  (`harbor/trial/trial.py` `_run_separate_verifier`, `3cb6273`).
- **Known answers.** `evals/harbor/tests/test_from_pr_verifier.py`, 22 cases. Each renders the template with a language and a test
  command, builds the base list with the Dockerfile's own command, and checks the reward and `integrity`:
  - Python and JavaScript test modules may change;
  - each language's setup files may not, nor helpers or data beside the hidden tests;
  - the hidden tests replace the agent's copies;
  - a failing test command scores 0 with `integrity` 1;
  - an unknown language exits 1;
  - the quality export lists added, changed and removed files.

  All 22 pass in Ubuntu 24.04 (2026-11-20, from this branch), and with the JavaScript setup-file list emptied in the template,
  the tests fail. The new file skips unless GNU
  `stat` is there; the hosted runner of `evals-tests.yml` has it. Ruff is clean.
- **Not changed:** the 21 bug-fix tasks keep their own copies of the old `test.sh`. They are Python tasks, so the rules are the same.
- **Not proved:** no JavaScript or TypeScript task has run on Databricks. `docs/customer-tasks.md`, "Known limits", says so.

## Deferred: SQL and data-pipeline tasks
SQL and pipeline changes rarely have tests that run offline, so `task-from-pr` makes few tasks from them. They are graded on Databricks,
not with a local engine: the answer is the merged version's output on fixture data, run through the SQL Statement API on the eval
warehouse, with upstream models as CTEs and fixtures as inline `VALUES`, so nothing is written to Unity Catalog. `cap-trial` has had
`CAN_USE` on the `cap-evals` warehouse since M16 PR-G2b; the grader should be built on rewardkit (M16 PR-Q). No public repository with
Databricks SQL, a permissive license and enough pull requests was found to stand in, so the stand-in is an open choice. Until then, `docs/customer-tasks.md` points SQL work at a component task for
the SQL MCP server (`evals/kit-tests/tasks/components/mcp-sql`).
