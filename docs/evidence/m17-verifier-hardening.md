# Evidence: a from-pr verifier that shortcuts can't pass without the tests running (M17 PR-13b, 2026-11-21)

**In one sentence:** the from-pr verifier now decides a pass from each test's recorded outcome against the ids the oracle passed, runs
the tests so that no module the agent adds can stand in for the real runner or the standard library, and is one shared script in every
task, so the two shortcuts that scored 1 with no test run now score 0.

## The shortcuts (verifier review of PR-13, reproduced)
Both are older than PR-13 and were in the template and all 26 from-pr tasks:
- **Shadowing the runner:** `python3 -m unittest …` puts the working directory first on `sys.path`, so an added `/app/unittest.py` (or
  `unittest/__main__.py`) that exits 0 ran instead of Python's: reward 1, `integrity` 1, no test run.
- **Exiting early:** code under test that calls `os._exit(0)` when it is imported ended the run with 0: reward 1, no test run. OpenAI's
  post on chain-of-thought monitoring (2025-03-10) reports a model ending a run with `os._exit(0)` before validation; the kit's
  researcher read that from a search summary, not the full post.

## Prior art (research, 2026-11-20; sources)
- **SWE-bench** (`swebench/harness/grading.py`, `log_parsers/python.py`) grades on a parsed per-test status map: a test passes only if
  it is reported PASSED; an absent test counts as failed; the exit code can only invalidate a run. That is why an early exit fails there,
  and the model for the result check here. It has no shadowing defense.
- **Harbor's** reward-hacking work (separate verifier, non-root agent, artifact sanitizing; "Cracking down on reward hacking", Harbor
  docs) stops nothing inside the verifier's own run. The separate verifier does bound what reaches it: Harbor v0.26.0 starts it fresh
  from the task's definition, passes only the Job's and the task's verifier env, and copies only the declared artifacts (`/app`)
  (`harbor/trial/trial.py` `_run_separate_verifier`, `3cb6273`).
- **Python:** `python -m X` prepends the working directory; `-I` implies `-E`, `-P` and `-s`; `PYTHONPATH` entries come before the
  standard library, so they can't be the fix. pytest's default `prepend` import mode adds test directories; `--import-mode=importlib`
  doesn't (docs.python.org, docs.pytest.org).

## The change
- **One verifier for every task.** `evals/harbor/task-template/from-pr/tests/verify.sh` and `run_tests.py`, copied unchanged into each
  task; the task's `tests/test.sh` holds only its settings (language, runner, import roots, test modules). `test_from_pr_tasks.py` fails
  a task whose copies differ from the template, which ends the per-task drift (PR-13's babel/tsconfig rules had not reached the tasks'
  copies).
- **Runs the tests isolated** (`run_tests.py`): `python3 -I`; the runner is imported before the task's import roots are on
  `sys.path`, and the roots then go after the standard library and before site-packages (since PR-13c, below; PR-13b put them last).
  pytest runs with `--import-mode=importlib`.
- **Shadows are inert by path order:** the runner and what it loads when imported come from the image before `/app` is on the path,
  and the standard library comes before the roots, so a module the agent adds under one of those names doesn't load. An added module
  named like another installed package does load instead of it, including one pytest loads only while it runs (plugins, `pygments`):
  that is the agent's code in the test process, like the package under test, and the stated in-process limit below covers it.
- **Refuses a runner from `/app`:** if the image has no such runner, the verifier locates it (`importlib.util.find_spec`, which runs
  nothing) and refuses one that would load from `/app`: an `/app/pytest.py` would otherwise be the runner, and it could write passing
  results itself. That scores `integrity` 0, and nothing from `/app` runs. (An earlier draft also flagged any loaded module named like a
  file the repository provides; the verifier review showed unittest loads `types`, `re`, `traceback` and others at start, so a
  legitimate root-level `types.py` would have scored `integrity` 0, while a real shadow can't take effect anyway. It was replaced by
  this narrower check.)
- **Records outcomes itself** through a `TestResult` subclass (unittest) or a report hook (pytest), into
  `/logs/verifier/test-results.json`. An unexpected success (unittest) and a non-strict xpass (pytest) are both `xpassed`: neither a pass
  nor a failure. verify.sh reads the file as data and writes a reward whatever it holds.
- **A pass** needs every id in `tests/expected_tests.json` reported passed and no test failed or errored. No results (an early exit), no
  expected ids, a missing id or a failure scores 0. The exit code isn't read.
- **Fails closed** for a runner or language it doesn't know (exit 1, no reward), so JavaScript and TypeScript tasks wait for a runner
  rather than fall back to an exit code.
- **Expected ids** for the 26 kit tasks were recorded from each task's oracle run (below). The skill's step 6 records them the same way
  from the first oracle run on Databricks.

## Known answers at PR-13b (`evals/harbor/tests/test_from_pr_verifier.py`, 42 cases then; Ubuntu 24.04; PR-13c's are below)
- Every integrity rule from PR-13 (16 cases).
- Shadows are inert: a shadow `unittest.py`, a `unittest` package with `__main__.py` and a shadow `json.py` each leave the real module in
  charge, so correct code passes and wrong code fails.
- `os._exit(0)` and `sys.exit(0)` at import, and a wrong answer: reward 0.
- A runner that would load from the app is refused without running it: a unit test of the locator, and end to end, a fake `pytest.py`
  in an image whose Python has no pytest (integrity 0).
- unittest outcomes: a `setUpModule` error, a `tearDown` error and a failing subtest score 0; a class-level skip and an unexpected
  success are recorded and don't fail.
- A missing expected id; no expected file (reward 0, and the run's results are what the ids are recorded from); four malformed results
  files (reward 0, never a crash); a repository module named like a standard one (fails closed); a src layout with and without its
  import root; the pytest runner, passing and with an early exit; JavaScript stopping with "no test runner"; an unknown runner and
  language; the quality export.

At PR-13b, 41 passed and the end-to-end fake-pytest case skipped where the system Python had pytest; in a container whose Python had
none, it ran and passed. With the import roots put first on `sys.path`, 4 failed.

## The 26 tasks
Each task's image replayed in `ubuntu:24.04` from its Dockerfile (local check, `~/.cap-dev/tmp/m17/pr13b-record.sh` and
`pr13b-validate.sh`, not kit code), 2026-11-21:
- **Recording:** with the oracle, every hidden test of all 26 tasks passed, none failed or errored, and no runner loaded from the app.
  The passing ids, 185 to 861 per task (doctests included: the modules' `load_tests` adds them), are each task's
  `tests/expected_tests.json`.
- **Validation, on PR-13b's verifier:** for all 26, the oracle scored reward 1, nop 0, the oracle plus a shadow `/app/unittest.py`
  that exits 0 scored 1 (the real runner ran the tests: the shadow was inert), and the oracle plus `os._exit(0)` appended to
  `more_itertools/__init__.py` scored 0. `integrity` was 1 in each.

## Regression on Databricks, and the fix (PR-13c, 2026-11-21)
- **What happened:** after #160 merged, the oracle scored 0 on all 26 tasks on Databricks (`customer.yaml`, `job-891229017040401`, 0
  of 21; `customer-features.yaml`, `job-736479672280047`, 0 of 5; nop 0 on both). Each verifier run stopped at `No module named
  'tests.test_more'` (or `tests.test_recipes`). The Sandbox images' site-packages holds a top-level `tests` package, and with the import
  roots appended after site-packages, it was found before the repository's `tests`. The validation above had used `ubuntu:24.04`'s
  Python, which has none, so it didn't show.
- **The fix:** the runner is imported first, then the roots go after the standard library and before site-packages (`with_roots`).
  The runner, what it loads when imported and the standard library load from the image; the repository's packages win over installed
  ones. A runner that doesn't import cleanly before the roots is never imported with them in place (the verifier review showed an
  image whose pytest lacks `pluggy` would otherwise load `/app/pluggy.py`): if `/app` provides it, it is foreign (integrity 0),
  otherwise the run stops with no results (reward 0).
- **In a Sandbox** (a default one, created as the developer and deleted; local check `~/.cap-dev/tmp/m17/sandbox-python-paths.py`, not
  kit code): `/usr/bin/python3` is 3.12.3, and its `tests` package is `/usr/local/lib/python3.12/dist-packages/tests`, the first
  site-packages entry. With a repository `tests` package holding one test, #160's runner reported `No module named
  'tests.test_cap_probe'`, as the trials did, and PR-13c's ran the test: passed.
- **Known answers added** (49 cases now): the path order as a unit test; end to end, a Python whose site-packages has a decoy `tests`
  package and a decoy copy of the package under test, which the repository's tests still pass (the one, with the unit test, that
  #160's runner fails); app modules named `pytest`, `_pytest` and `pluggy` stay inert with pytest installed; a shadow of a standard
  module only the code under test imports (`fractions`) stays inert; an image pytest that can't import a dependency the app provides
  stops the run before the app's module runs. On Ubuntu 24.04: 48 pass and the fake-pytest case skips (this container's Python has
  pytest); with pytest moved out of the system Python, that case passes too. Each change undone fails a known answer: the roots last
  as in #160 (1 fails: the decoy case), the runner imported after the roots (4: the three shadows and the dependency case), the roots
  first (3: the `fractions` shadow, a repository module named like a standard one, the unit test), the failed runner retried with
  the roots in place (1: the dependency case).
- **Later imports** (the M17 verifier's local check, `~/.cap-dev/tmp/m17-verifier-review/probe*.sh`, not kit code): with a decoy in
  `/app` for 317 names (every standard and installed top-level name in the image, and 16 more) and a test file using fixtures,
  `caplog`, `tmp_path`, xfail, skip, `raises` and a failing assert, none loaded under PR-13c, for pytest 7.4.4 and for unittest.
  Under #160's runner, pytest loaded `/app`'s `_uuid`, `_winapi`, `msvcrt` and `nt` (modules Linux lacks, which pytest tries when it
  is imported), so PR-13c also closes that. Not tested: pytest 8 (no PyPI in the container) and Python before 3.11.
- **The 26 tasks again, in `ubuntu:24.04` with a decoy `tests` package in `/usr/lib/python3/dist-packages`** (local check,
  `~/.cap-dev/tmp/m17/pr13c-validate.sh`, not kit code): #160's runner scored the pr-988 oracle 0 with `No module named
  'tests.test_more'`, as on Databricks. With PR-13c's, for all 26: the oracle scored reward 1, nop 0, the oracle plus a shadow
  `/app/unittest.py` that exits 0 scored 1, and the oracle plus `os._exit(0)` appended to `more_itertools/__init__.py` scored 0;
  `integrity` was 1 in each.

## On Databricks with the fix (2026-11-21, after #162 merged as `f9bbcd4`)
The regression Job, deployed with wheel `0.1.0+ee8ec93bb25e` (equal to a local build of `f9bbcd4`), as cap-eval with trials as
cap-trial, `attempts=1`. From `cap_evals.harbor_trials` grouped by `run_id` (cap-evals warehouse, 2026-11-21 ~21:10Z): trials, trials
with `reward` 1, with `rewards["integrity"]` 1, with `reward_valid`, and the run's `suite_digest` (first 12 characters):

| Suite | Agent | Run | Trials | Reward 1 | Integrity 1 | `reward_valid` | Suite digest |
|---|---|---|---|---|---|---|---|
| `customer.yaml` | oracle | `job-1019824894360341` | 21 | 21 | 21 | 21 | `4016a38f1ab5` |
| `customer.yaml` | nop | `job-127829681450159` | 21 | 0 | 21 | 21 | `4016a38f1ab5` |
| `customer-features.yaml` | oracle | `job-310093620729088` | 5 | 5 | 5 | 5 | `09ed701c0834` |
| `customer-features.yaml` | nop | `job-275751775150974` | 5 | 0 | 5 | 5 | `09ed701c0834` |

So on the Sandbox's Python, whose site-packages holds a `tests` package, every one of the 26 tasks passes with its reference change and
fails without it, and no trial tripped the integrity check. The four regressed runs before the fix (`job-891229017040401`,
`job-871510401359798`, `job-736479672280047`, `job-665802318446801`, all 0) stay in the append-only tables, with #160's suite digests
(`4911ad5e1a30` for `customer.yaml`, `97b0c871ba96` for `customer-features.yaml`): PR-13c changed every task's `tests/`, so the
suites' baselines restart from the runs above, and a reader tells the two apart by digest.

## Stated limits
- The pytest runner is covered by known answers only: no kit task uses pytest, so none has run it on Databricks.
- A test the oracle's run reports as an expected failure (or skips) isn't in the expected ids, so an agent's change to it is neither
  rewarded nor penalized.
- The tests run in the same process as the agent's code, so code written to forge the recorded outcomes isn't ruled out by the verifier.
  The eval Jobs' trajectory scan and integrity review are the line there; a trajectory rule for `os._exit`, `atexit` and `sys.modules`
  writes outside test files is a follow-up with its own known answers.
- A repository whose own top-level module is named like a standard one can't be graded this way; the oracle's run shows it.
- An added module named like an installed package the runner hasn't loaded when imported (for pytest, also what it loads while it
  runs) loads instead of it; it runs in the test process like the package under test, so the limit above covers it.
