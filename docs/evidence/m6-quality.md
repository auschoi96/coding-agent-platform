# Evidence: mechanical quality checks, M6 Phase 2 item 9 (2026-11-04)

## Design (Austin, 2026-11-04)
- **After the trial, not in the verifier, and without RewardKit.**
  - The plan said "RewardKit in task verifiers". At Harbor `c23909f`, RewardKit (`packages/rewardkit`, 0.2.4) is a scoring framework:
    generic criteria (run a command, check a file, JSON and SQL checks, trajectory checks) combined into one reward or several, plus
    LLM judges. It has no lint, scope or security checks of its own, and it depends on `litellm`. Isolation is opt-in per criterion and
    needs overlayfs (a root `mount` or `fuse-overlayfs`).
  - It would have to be baked into every task image, because Harbor's lint (`verifier-runtime-install`) forbids installing in a
    verifier at run time.
  - Instead, the from-pr verifier saves the change, and a Job task scores it outside the sandbox. Tools then upgrade without rebuilding
    images or re-running trials, and the approach works with customers' prebuilt images. Judges (item 10) can follow the same pattern.
- **Scanners.**
  - **Bandit** (Apache-2.0, Python) for security and **detect-secrets** (Apache-2.0) for secrets, both from PyPI.
  - Not **Gitleaks**: it has no PyPI package, and serverless Job environments take pip packages only. Austin chose detect-secrets over
    a binary download with a pinned checksum.
  - Not Semgrep's registry rules: they are under the "Semgrep Rules License v1.0", which isn't open source, and Semgrep sends metrics
    whenever its rules come from the registry (`MetricsState.AUTO` in `cli/src/semgrep/metrics.py`). OpenGrep's rules repository is
    archived, with no clear licence.
  - **ruff** for lint.
  - Pins: `ruff==0.17.3`, `bandit==1.9.4`, `detect-secrets==1.5.0`.
- **detect-secrets verifies found secrets over the network by default.**
  - `scan` without `--no-verify` enables a filter that calls the vendor's API with each secret it finds: AWS STS, Slack, Stripe, IBM,
    Mailchimp, Telegram and others (`detect_secrets/core/usage/filters.py`, `plugins/*.py` at 1.5.0).
  - The quality task always passes `--no-verify`.
  - ruff and Bandit have no network code; Bandit's matches for `requests` are names of its own checks.
- **Report only.** No score or gate reads the table.

## What was built
- **From-pr verifier (`task-template/from-pr/tests/test.sh`, all 21 tasks).** Before the integrity check, it writes
  `/logs/verifier/quality/changed.txt` (`A|M|D <path>` per changed file) and the base and agent versions of each changed regular file,
  up to 1 MB each, into `base/` and `agent/`. The base versions come from `/opt/cap-base`, a copy of the base files that the task
  Dockerfile builds outside `/app`, like the manifest. The agent can't change either, because the verifier sandbox builds its own image.
- **`evals/harbor/cap_harbor/quality.py`, task `quality` in both eval Jobs.** It runs after `harbor` (`run_if: ALL_DONE`) in an
  environment with the three tools, and appends one row per from-pr trial to `cap_evals.harbor_quality`. Trials without an export get no
  row. Each row has:
  - **Scope against the reference change** (the files `solution/solve.sh`'s patch touches): extra, missed and new files, dependency
    manifests changed outside the reference, and lines added and removed. Test files are left out: test modules, the hidden test files
    and the files beside them.
  - **New findings:** ruff (default rules, `--isolated`), Bandit (with medium and high severity also counted separately) and
    detect-secrets, comparing the agent's version of each changed non-test file with its base version. A finding counts as new when the
    agent's version has more of it, by file, rule and message, because line numbers move.
  - **Details:** a JSON list of the files and findings, at most 50 per tool. Secrets appear only as detect-secrets' hash.
- **Table `cap_evals.harbor_quality` (Terraform).** Append-only, with `prevent_destroy`. `cap-eval` gets `SELECT`/`MODIFY` and
  `eval_readers` get `SELECT`. A re-score with other tool versions appends a newer row.
- **`cap_harbor/results.py`.** Its Harbor imports moved inside `trial_rows`, so `append()` works in the quality task's environment,
  which has no Harbor.

## Checks
### Local (Colima, pr-1342, as a non-root user)
`~/.cap-dev/tmp/item8/test-quality.py` (not kit code) checks the reference-patch parser, the test-file rule and the multiset delta,
plus three scenarios exported by the real verifier:

| Scenario | Scope | New findings |
|---|---|---|
| oracle | 1 file, 5 lines added, the same as the reference; 0 extra, 0 missed | none |
| nop | nothing changed; 1 missed file | none |
| oracle plus planted issues: a line in `recipes.py`, `notes.txt`, `requirements.txt`, an unused `import os`, an `eval`, a fake AWS key | 4 files, 3 extra, 2 new, 1 dependency manifest, 15 lines added (5 + 1 + 1 + 1 + 7) | ruff F401 (`os` unused) and I001 (import order); Bandit B307 (`eval`, medium); detect-secrets "AWS Access Key" (hash only) |

A task without a reference gets NULL scope columns and still counts its findings. No secret text reaches the details.

### Databricks
One-time runs as `cap-eval` on a scratch upload of the branch (`/Workspace/Shared/cap-scratch-item9/`), no results table. The oracle run
added a scratch variant of pr-1342 with the same planted issues; it wasn't committed.

| Run | Agent | Tasks | reward, integrity |
|---|---|---|---|
| `954345888341657` | oracle | the 21 tasks + the planted-issues variant | 1, 1 on all 22 |
| `783058707860424` | nop | the 21 tasks | 0, 1 on all 21 |

Both runs had 0 errors and 0 retries, and each Harbor job took about 7 minutes. Then `quality.py` scored both runs' real exports, print
only (run `900994376122976`, the quality environment as `cap-eval`):
- **All 21 oracle trials** match their reference exactly: 0 extra and 0 missed files, lines added and removed equal to the reference's,
  and 0 new lint, security or secret findings.
- **All 21 nop trials** changed nothing.
- **The planted-issues variant** scored as it did locally: 4 files changed, 3 extra, 2 new, 1 dependency manifest, 15 lines added, 2 lint,
  1 security and 1 secret finding.

## Limits
- **from-pr tasks only.** Other tasks have no export: Terminal-Bench tasks and the kit's `cap-fix-median`.
- **Python only for lint and security.** ruff and Bandit check Python; detect-secrets checks any text file. Customers with other languages
  add a scanner to `findings()` the same way.
- **A smaller diff isn't always a better one.** Scope compares the agent with the pull request's own change, so these are signals to
  read, not scores.
- **Image size.** `/opt/cap-base` doubles the repository's size in each task image.
