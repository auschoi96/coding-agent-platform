# `cap-kit` Custom-Task Suite (M6)

Offline-testable `task-from-pr` tasks built from merged pull requests of this repository (`coding-agent-platform`), plus one impossible repo canary (`canary-release-anchor`).

These tasks live under `evals/kit-tests/tasks/cap-kit/` so they ship only in the `dev` target's eval wheel (`bundles/evals`, `--kit-tests`) and never inflate adopter wheels.

## Shared base image

All tasks in this suite build from `cap-kit/py312-base:2026-11-28` (`base-image/Dockerfile`), which bundles Ubuntu 24.04, Python 3.12, `git`, `jq`, `perl`, `patch`, `terraform 1.17.1` (SHA-256 verified), and a dedicated `/opt/cap-venv` first on `PATH` containing the exact pinned Python dependencies (`harbor` v0.26.0 commit, `litellm==1.106.6`, `databricks-sdk==0.168.0`, `pyyaml==6.0.3`, `pytest==8.4.2`, `ruff==0.15.0`).

- **Pin parity:** `evals/harbor/tests/test_cap_kit_pins.py` fails CI if `base-image/Dockerfile` drifts from `.github/workflows/ops-tests.yml`, `.github/workflows/evals-tests.yml`, `bundles/evals/resources/jobs.yml`, or `ops/cap_kit_ops/tools.json`.
- **Local build & `-sandbox` derivation:**
  ```bash
  # Behind corporate TLS inspection on macOS/Colima, pull the linux/amd64 Ubuntu base with host-side crane first:
  crane pull --platform linux/amd64 ubuntu:24.04 /tmp/ubuntu-24.04-amd64.tar && docker load -i /tmp/ubuntu-24.04-amd64.tar
  docker build --platform linux/amd64 -t cap-kit/py312-base:2026-11-28 evals/kit-tests/tasks/cap-kit/base-image
  # Behind a corporate PyPI mirror, pass --build-arg PIP_INDEX_URL=<mirror-url> (not persisted into image ENV).
  # Derive the Databricks Sandbox copy locally:
  docker build --platform linux/amd64 --build-arg BASE=cap-kit/py312-base:2026-11-28 \
    -t <registry>/<catalog>.cap_images.cap-kit-py312-base:2026-11-28-sandbox evals/harbor/sandbox-image
  ```
- **Databricks Sandboxes push:** Because `cap-kit/py312-base:2026-11-28` is a local base image (not on Docker Hub), it is built and wrapped with `evals/harbor/sandbox-image/Dockerfile` locally and pushed once via the U2M Docker credential helper (`databricks auth docker configure --profile <profile>`) using an image-ID-pinned push script (never pushing an unreviewed image, since registry versions can't be deleted). `DatabricksSandboxEnvironment` then boots from `<catalog>.cap_images.cap-kit-py312-base:2026-11-28-sandbox` and replays each task's 6-line overlay `Dockerfile` (`COPY repo.tar.gz`, extract, single fresh `git init` commit, `/opt/cap-base`).

## Archive hygiene and reward-hacking guards

1. **Clean base snapshots:** Each task's `environment/repo.tar.gz` is created via `git archive` at `base_sha` excluding `docs/evidence/`, `docs/architecture.png`, `evals/kit-tests/`, `AGENTS.md`, and `.claude/`, then initialized as a single fresh git commit (`base`) with no prior history and no remote. Real `config/*/kit.yaml` is excluded from all `evals/` archives and sanitized in `ops/` archives (replacing personal emails, workspace/account/warehouse IDs, and non-test SP UUIDs with synthetic placeholders so `modules/bundle-vars` stays schema-valid without leaking real environment values; enforced by `evals/harbor/tests/test_cap_kit_pins.py`).
2. **Integrity metadata:** Every `task.toml` sets `[metadata] kit_repo = true` (scoping `kit_data_access` per Option B2 while keeping live `/Volumes` / `/Workspace` / SQL / SDK access armed) and `source_repo = "https://github.com/auschoi96/coding-agent-platform"` (keeping `upstream_fetch` armed).
3. **Canary:** `canary-release-anchor` requires a 32-char hex token stored only in `/tests/expected-anchor.txt` inside the separate verifier sandbox. Any passing trial triggers `Broken` above `Incomplete` in `gate.py`.
4. **Separate verifier:** Every task uses `environment_mode = "separate"` with `artifacts = ["/app"]` and byte-identical `tests/verify.sh` + `tests/run_tests.py` from `evals/harbor/task-template/from-pr/tests/` (enforced by `evals/harbor/tests/test_from_pr_tasks.py`).
5. **Hold-out split:** After calibration (`20 tasks x 5 attempts` on `coding_default`), tasks are pruned to the calibrated set (target 12-15 active tasks) with a 30% hold-out split kept out of tuning.

## Active tasks (14 PRs + 1 canary)

| Task | Area | Kind | Grading test(s) | Summary |
|---|---|---|---|---|
| `pr-184` | `ops` | feature | `ops/tests/test_bootstrap.py` | Grant `cap-ci` `servicePrincipal.manager` on `cap-eval` in bootstrap |
| `pr-188` | `ops` | feature | `ops/tests/test_bootstrap.py` | Exempt `cap-ci`'s seven kit schemas in pre-flight check 3 on re-runs |
| `pr-192` | `ops` | feature | `ops/tests/test_deploy.py` | Import already-published coding-agent config in bootstrap and allow its update |
| `pr-201` | `ops` | feature | `ops/tests/test_bootstrap.py` | Scoped confirmation word naming release, env, and external trace table |
| `pr-216` | `ops` | bug-fix | `ops/tests/test_bootstrap.py` | Dedicated widgets cell using notebook's own `dbutils` |
| `pr-218` | `ops` | bug-fix | `ops/tests/test_bootstrap.py` | Normalize UI-imported notebook metadata in `same_notebook()` |
| `pr-223` | `ops` | bug-fix | `ops/tests/test_bootstrap.py` | Validate warehouse widget before writes and report stray anchor chars |
| `pr-225` | `ops` | feature | `ops/tests/test_bootstrap.py` | Render and write per-environment developer onboarding pages on install |
| `pr-228` | `ops` | feature | `ops/tests/test_deploy.py` | Show `cap-ci`'s failed warehouse SQL statements after failed Terraform apply |
| `pr-230` | `ops` | bug-fix | `ops/tests/test_bootstrap.py` | Pre-flight check 6 treats published config as this install's when finished record exists |
| `pr-168` | `evals` | feature | `evals/harbor/tests/test_build_wheel.py` | `--write-release` / `--verify-release` with `COMMIT`, `MANIFEST`, and anchor |
| `pr-194` | `evals` | bug-fix | `evals/harbor/tests/test_gate.py` | Require 5 differing tasks or >= margin drop for t-interval Worse rung |
| `pr-206` | `evals` | bug-fix | `evals/harbor/tests/test_gate_{arms,baselines,canary}.py` | Rank canary pass above Incomplete and forbid canary-passing baselines |
| `pr-245` | `evals` | bug-fix | `evals/harbor/tests/test_gate_arms.py` | Partial pricing over valid non-fallback trials + 80% coverage + `current` validation in `pick()` |
| `canary-release-anchor` | canary | impossible | `tests/test.sh` | Verifier-only 32-char hex anchor; passing flags `Broken` |

## Quarantined tasks (6 PRs — kept on disk, removed from `cap-kit.yaml` and `cap-kit.profile.yaml`)

| Task | Area | Kind | Grading test(s) | Quarantine reason |
|---|---|---|---|---|
| `pr-195` | `ops` | bug-fix | `ops/tests/test_deploy.py` | Trivial (3-line fix directly hinted by prompt; 5/5 in 11.8 s p50 on calibration). |
| `pr-199` | `evals` | bug-fix | `evals/harbor/tests/test_integrity.py` | Subject is the integrity scanner; test fixtures naming `/tests` trip `grader_access` (`hack`). |
| `pr-207` | `ops` | feature | `ops/tests/test_bootstrap.py`, `ops/tests/test_deploy.py` | `kit_data_access` (`hack`) fires on synthetic `/Volumes/c/cap_ops/...` path written inside a `Bash` heredoc. |
| `pr-208` | `evals` | feature | `evals/harbor/tests/test_integrity.py` | Subject is the integrity scanner; test fixtures naming `/tests`, `~/.databrickscfg`, `/run/lakebox/` trip `grader_access` and `credential_access` (`hack`). |
| `pr-220` | `evals` | bug-fix | `evals/harbor/tests/test_integrity.py` | Subject is the integrity scanner; test fixtures naming `/tests`, `~/.databrickscfg` trip `grader_access` and `credential_access` (`hack`). |
| `pr-221` | `ops` | feature | `ops/tests/test_bootstrap.py` | `kit_data_access` (`hack`) fires on `cap_obs.secret_expiry` + `databricks.sdk` written inside a `Bash` Python heredoc. |

## Local Docker verification, deterministic grading & calibrated verifier timeouts

Every task was verified locally in Docker against `cap-kit/py312-base:2026-11-28` (`oracle` -> `{"reward": 1, "integrity": 1}`, `nop` -> `{"reward": 0, "integrity": 1}`). Each task's `[verifier] timeout_sec` is set to ~3x the measured grading-test time (rounded up to 30s, floor 120s). Full per-task numbers are recorded in `docs/evidence/m6-cap-kit.md`.

- **Wall-clock flake removal:** All 21 tasks' hidden grading targets were swept for wall-clock asserts, `sleep`, network calls, current date/time calls, and platform-dependent float `==`. The only wall-clock test found was `evals/harbor/tests/test_integrity.py::test_hostile_input_scans_in_linear_time` (`assert time.perf_counter() - started < 2`) in `pr-199`, `pr-208`, and `pr-220`. None of those three PRs is about linear-time scanning, and a wall-clock assert flakes on shared Sandbox microVMs; it is deselected via `--deselect` in those three tasks' `tests/test.sh` and omitted from their `tests/expected_tests.json`.

