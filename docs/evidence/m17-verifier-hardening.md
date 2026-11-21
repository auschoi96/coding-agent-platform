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
- **Runs the tests isolated** (`run_tests.py`): `python3 -I`, with the task's import roots at the end of `sys.path`, after the standard
  library and site-packages, so `unittest`, `pytest`, `json` and every installed module resolve to the real ones. pytest runs with
  `--import-mode=importlib`.
- **Shadows are inert by path order:** with the roots last, any module the agent adds under a name the standard library or
  site-packages already provides loses to the real one. Only the runner's own name is also checked explicitly (next item); another
  shadow isn't refused, it simply doesn't load.
- **Locates the runner before importing it** (`importlib.util.find_spec`) and refuses one that would load from `/app`: in an image
  without pytest, an `/app/pytest.py` would otherwise be the runner, and it could write passing results itself. That scores `integrity`
  0, and nothing from `/app` runs. (An earlier draft also flagged any loaded module named like a file the repository provides; the
  verifier review showed unittest loads `types`, `re`, `traceback` and others at start, so a legitimate root-level `types.py` would have
  scored `integrity` 0, while a real shadow can't take effect with the roots last anyway. It was replaced by this narrower check.)
- **Records outcomes itself** through a `TestResult` subclass (unittest) or a report hook (pytest), into
  `/logs/verifier/test-results.json`. An unexpected success (unittest) and a non-strict xpass (pytest) are both `xpassed`: neither a pass
  nor a failure. verify.sh reads the file as data and writes a reward whatever it holds.
- **A pass** needs every id in `tests/expected_tests.json` reported passed and no test failed or errored. No results (an early exit), no
  expected ids, a missing id or a failure scores 0. The exit code isn't read.
- **Fails closed** for a runner or language it doesn't know (exit 1, no reward), so JavaScript and TypeScript tasks wait for a runner
  rather than fall back to an exit code.
- **Expected ids** for the 26 kit tasks were recorded from each task's oracle run (below). The skill's step 6 records them the same way
  from the first oracle run on Databricks.

## Known answers (`evals/harbor/tests/test_from_pr_verifier.py`, 42 cases; Ubuntu 24.04)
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

41 pass and the end-to-end fake-pytest case skips where the system Python has pytest; in a container whose Python has none, it runs and
passes. With the import roots put first on `sys.path`, 4 fail.

## The 26 tasks
Each task's image replayed in `ubuntu:24.04` from its Dockerfile (local check, `~/.cap-dev/tmp/m17/pr13b-record.sh` and
`pr13b-validate.sh`, not kit code), 2026-11-21:
- **Recording:** with the oracle, every hidden test of all 26 tasks passed, none failed or errored, and no runner loaded from the app.
  The passing ids, 185 to 861 per task (doctests included: the modules' `load_tests` adds them), are each task's
  `tests/expected_tests.json`.
- **Validation, on the final verifier:** for all 26, the oracle scored reward 1, nop 0, the oracle plus a shadow `/app/unittest.py`
  that exits 0 scored 1 (the real runner ran the tests: the shadow was inert), and the oracle plus `os._exit(0)` appended to
  `more_itertools/__init__.py` scored 0. `integrity` was 1 in each.

## Stated limits
- The pytest runner is covered by known answers only: no kit task uses pytest, so none has run it on Databricks.
- A test the oracle's run reports as an expected failure (or skips) isn't in the expected ids, so an agent's change to it is neither
  rewarded nor penalized.
- The tests run in the same process as the agent's code, so code written to forge the recorded outcomes isn't ruled out by the verifier.
  The eval Jobs' trajectory scan and integrity review are the line there; a trajectory rule for `os._exit`, `atexit` and `sys.modules`
  writes outside test files is a follow-up with its own known answers.
- A repository whose own top-level module is named like a standard or installed one can't be graded this way; the oracle's run shows it.
- Not yet on Databricks: oracle and nop for the 26 tasks on Harbor v0.26.0 with trials as `cap-trial`, after this merges (Austin's call
  on timing). The two customer suites' digests change, so their baselines restart.
