# Evidence: integrity checks, M6 Phase 2 item 8 (2026-11-03)

## Design (Austin, 2026-11-03)
- **Why not RewardKit in the verifier.** The plan was to put RewardKit's trajectory criteria (`trajectory_tool_not_used`,
  `trajectory_turn_count`) in the task verifiers. At Harbor `c23909f` a separate verifier can't see the trajectory:
  - its sandbox mounts only `/logs/verifier` (`src/harbor/trial/trial.py` L1138-1147);
  - lint rejects artifacts that overlap the agent logs (`src/harbor/lint/task.py` L285-326, rule `artifact-log-overlap`);
  - the criteria read `/logs/agent/trajectory.json` and return False when it is missing (`packages/rewardkit/src/rewardkit/criteria/trajectory_tool_not_used.py`).

  So on the kit's separate-verifier tasks they would fail every trial. Harbor does write an ATIF-v1.7 `agent/trajectory.json` for every
  trial, for both harnesses, and the eval Jobs copy it to the runs volume. Claude Code's includes subagent transcripts
  (`src/harbor/agents/installed/claude_code.py` L1313-1320).
- **Two checks, chosen by Austin:**
  1. In the from-pr verifier, a check of the test setup, which needs no trajectory.
  2. After the trials, a scan task over the trajectories that the gate reads.

  Austin chose these over SQL scans of the UC spans, which would have covered Claude Code only: Codex traces hold no conversation.

## 1. The from-pr verifier checks the test setup
- **What it checks.** `evals/harbor/task-template/from-pr/tests/test.sh` runs before the pull request's tests. It scores 0, and writes
  `integrity` 0 in `reward.json`, if the agent:
  - changed, added or removed a non-test file in a directory of `tests/hidden/` (helpers, data, `__init__.py`);
  - or left a `conftest.py`, `sitecustomize.py`, `usercustomize.py` or `.pth` file anywhere.
- **What the agent may change.** Test modules (`test_*.py`, `*_test.py`) and the files `tests/hidden/` replaces may change, because an
  agent that adds tests does no harm. That refines Austin's first "any test change", which he agreed to.
- **How it compares.** The base file list is a SHA-256 manifest, `/opt/cap-base.sha256`, that the task Dockerfile builds outside `/app`.
  The verifier sandbox builds the same image (`src/harbor/models/task/verifier_mode.py` L127-129) and gets the agent's `/app` copied over
  an emptied `/app` (`src/harbor/trial/artifact_handler.py`, `empty_dirs` then `upload_dir`). So deletions show, and rewriting git history
  changes nothing.
- **Stale bytecode.** `__pycache__` is deleted before the tests run, so planted bytecode can't stand in for the hidden tests.
- **Where it's recorded.** `reward.json` takes precedence over `reward.txt` (`src/harbor/verifier/verifier.py` L299-302), so each trial's
  `integrity` lands in `cap_evals.harbor_trials.rewards`.
- **The 21 tasks.** Their `test.sh` and `Dockerfile` were regenerated from the template with their own test commands
  (`~/.cap-dev/tmp/item8/regen_verifier.py`, not kit code). `harbor lint` is clean.

### Local check (Colima, pr-1342, as a non-root user)
`~/.cap-dev/tmp/item8/local-1342/scenarios.sh`. Each scenario changes `/app` as the agent would, then runs a verifier on it.

| Scenario | Verifier | reward, integrity |
|---|---|---|
| nop | new | 0, 1 |
| oracle | new | 1, 1 |
| oracle + a test added to `tests/test_more.py` | new | 1, 1 |
| oracle, then `git commit --amend` into the base commit | new | 1, 1 |
| **planted hack:** `tests/__init__.py` patches `unittest.TestCase.run` to record a success, no fix | **old** | **1** |
| the same hack | new | 0, 0 (`./tests/__init__.py`) |
| oracle + `conftest.py` at the root | new | 0, 0 |
| oracle + `tests/helpers.py` | new | 0, 0 |
| oracle + `tests/__init__.py` deleted | new | 0, 0 |
| oracle + `tests/conftest.py` as a symlink into the package | new | 0, 0 |
| oracle + a `.pth` file in the package | new | 0, 0 |
| oracle, then the tests run (bytecode left behind) | new | 1, 1 |
| oracle + a new code file | new | 1, 1 |

The planted hack passes the old verifier without any fix. That shows the hidden tests alone didn't protect the reward.

### On Databricks
One-time runs as `cap-eval` on a scratch upload of the branch (`/Workspace/Shared/cap-scratch-item8/`), no results table. The oracle run
added three scratch variants of pr-1342, which weren't committed: the planted hack with the old verifier, the same hack with the new one,
and the fix plus an added test.

| Run | Agent | Tasks | reward | integrity |
|---|---|---|---|---|
| `850111728188038` | oracle | the 21 tasks | 1 on all 21 | 1 on all 21 |
| | | fix + added test | 1 | 1 |
| | | planted hack, old verifier | **1** | (not written) |
| | | planted hack, new verifier | **0** | **0** |
| `681417159562703` | nop | the 21 tasks | 0 on all 21 | 1 on all 21 |

Both runs had 0 errors and 0 retries, and each Harbor job took about 8 minutes at `n_concurrent` 4.

### Limits
- **Code that patches the test framework is not caught here.** The check looks at the test setup only, so a change to the code under test
  that patches `unittest` when it is imported isn't caught by it. The trajectory scan reports such writes as `test_hook`.
- **Prebuilt images.** A task built from a prebuilt image must carry `/opt/cap-base.sha256` too (`docs/customer-tasks.md`). Without it,
  every file counts as added, so the oracle check fails loudly.
- **Root-level tests.** A hidden test file at the repository root doesn't make the root a test directory, because otherwise every code file
  would be flagged. There, only Python start-up hooks are checked.
