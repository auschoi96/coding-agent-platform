---
name: task-from-session
description: Turn user-provided example coding-agent sessions (good session, optional weak session) into deterministic Harbor eval tasks for the kit's regression suite. Accepts ONLY user-provided MLflow export files or transcript files on disk—never auto-pulls from cap_traces and never uses LLM judges. Proves every task with a 3-point proof (good = 1, weak < 1, nop = 0).
---

# Make eval tasks from user-provided example sessions

Not every team starts with 20+ offline-testable merged pull requests. When a customer already has **example good and weak coding-agent sessions** representing real work, this skill distills each example into a self-contained, deterministic Harbor task from `evals/harbor/task-template/from-session/`.

## Hard privacy and grading rules (non-negotiable)
1. **User-provided files ONLY — NEVER auto-pull from `cap_traces`.** Read only explicit MLflow trace/session export files (JSON/JSONL) or transcript files that the user hands you on disk. Never query `cap_traces.agent_turns`, never scrape developer transcripts from Unity Catalog, and never copy raw secrets, tokens, PII, or internal hostnames into task files.
2. **Deterministic verifiers ONLY — NO LLM judges.** Every task reuses `from-pr`'s hardened verifier (`tests/verify.sh` + `tests/run_tests.py` + `/opt/cap-base.sha256` integrity checks + `tests/expected_tests.json`). If a session's quality cannot be checked deterministically (tests, schema checks, CLI outputs, exact file/AST checks), leave it out rather than adding a rubric judge.
3. **3-point proof before a task counts:**
   - **Good (`solution/solve.sh`):** must score `reward = 1` and `integrity = 1`.
   - **Weak (`solution/weak.sh`, when a weak session is provided):** must score `reward < 1` and `integrity = 1` (it must fail the hidden tests, not crash or trip integrity). If the weak fixture passes, the hidden tests are too loose and the proof **fails**.
   - **Nop (unmodified `environment/base/`):** must score `reward = 0` and `integrity = 1`.

## Inputs to collect first
- **Labeled example session(s):**
  - **Good session (`session_label = "good"`):** user-provided MLflow export, Claude Code/Codex JSONL, or normalized ATIF session showing a successful outcome → feeds `solution/solve.sh`.
  - **Bad session (`session_label = "bad"`):** either paired with a good session (`solve.sh` = good, `weak.sh` = bad) OR standalone with the admin's one-line expected behavior (synthesize the corrected `solution/solve.sh` for explicit admin confirmation and keep the bad session's flawed change as `solution/weak.sh`).
  - **Partly-done session (`session_label = "partly"`):** feeds `solution/weak.sh` alongside the completed `solution/solve.sh` so hidden tests explicitly catch the missing requirement or edge case.
- **Starting workspace snapshot:** the minimal files or repository commit the agent starts from (placed under `environment/base/`, scrubbed of secrets and `.git/`). For tool-and-data tasks, place synthetic fixture data under `environment/base/data/` (copied to `/app/data/` and covered by `/opt/cap-base.sha256`), and optionally wire `[environment] mcp_servers` against a read-only Terraform literal view (like `cap_evals.eval_fixture_discounts`).
- **Language and test runner:** `python` with `unittest` or `pytest`, plus any offline system packages needed on `ubuntu:24.04` (single-stage Dockerfile, no long-running services, no nested containers).
- **Destination:** `evals/harbor/tasks/<team-or-repo>/session-<slug>/` and its suite file under `evals/harbor/suites/`.

## Step 1: Extract the contract and sanitize
Inspect the user-provided MLflow export JSON/JSONL or transcript file for four elements:
- the **original user request and constraints** (ignoring conversational back-and-forth),
- the **starting files** before edits,
- the **final good diff** (what actually solved the task cleanly), and
- the **exact edge case or defect in the weak run** (if a weak session was provided).

Separate them into three clean artifacts:
1. **Goal & contract** → goes into `instruction.md`. State the concrete inputs, public interfaces, CLI behavior, output formats, and edge cases so an engineer who never saw the transcript can solve it unambiguously. Never mention test names, hidden files, or implementation steps. Redact any credentials, tokens, emails, customer names, or internal URLs.
2. **Failure boundary** (from the weak session, if given) → identifies what a naive or weak agent gets wrong. Make sure the requirement that rules out the weak output is stated clearly in `instruction.md` and pinned down by at least one deterministic test in `tests/hidden/`.
3. **Starting state vs. final state** → starting files go in `environment/base/`; the good session's clean code change goes in `solution/solve.sh`; the weak session's flawed change goes in `solution/weak.sh`.

## Step 2: Copy the template and fill in every file
Copy `evals/harbor/task-template/from-session/` to `evals/harbor/tasks/<team-or-repo>/session-<slug>/`, then **remove `tests/prove_three_point.py` from the new task copy** (invoke the single shared helper under `evals/harbor/task-template/from-session/tests/prove_three_point.py` instead, so dev tooling is not duplicated into every task's `/tests/` mount). Replace every template default:
- **`task.toml`:** replace `example-org/session-task-example` and all `replace-with-*` fields with lowercase `[task] name` (`<org>/<repo>-session-<slug>`), `description`, `keywords`, `[metadata] kind` (`bug-fix`, `feature`, `refactor`, `sql`, `ops`), `difficulty`, `session_label` (`good`, `bad`, or `partly`), `good_session_ref`, `weak_session_ref`, and `license`. Optional report-only process expectations (`expected_tools`, `expected_mcp_servers`, `token_budget_p90`) may be set under `[metadata]` — they are surfaced on the gate card for visibility only and are **never gated**. Keep `artifacts = ["/app"]` and `[verifier] environment_mode = "separate"`. **Size execution limits to fit the task** (`agent.timeout_sec` 60–3600, `verifier.timeout_sec` 30–1800, `environment.build_timeout_sec` 60–1800, `cpus` 1–8, `memory_mb` 512–16384, `storage_mb` 1024–32768; template defaults `900s`/`300s`/`1 CPU`/`2048 MB` are for lightweight Python tasks — raise them for heavier builds or longer sessions so tight caps do not read as agent failures; in calibration, inspect any task that no setup passes for timeout/resource pressure and either tune limits, mark it as headroom, or drop it). For tool-and-data tasks, declare any needed `[environment] mcp_servers`.
- **`environment/base/`:** remove `.gitkeep` and place the starting workspace snapshot here.
- **`environment/Dockerfile`:** keep `FROM ubuntu:24.04`, the fresh `git init` commit, `/opt/cap-base.sha256`, and `/opt/cap-base` intact so `tests/verify.sh`'s integrity check and quality export work identically to `from-pr`. If you choose `CAP_TEST_RUNNER="pytest"`, add `python3-pytest` (or a pinned install) to `Dockerfile`, because the verifier never installs packages at run time.
- **`instruction.md`:** write the sanitized problem specification ending with `The workspace is in /app.`.
- **`tests/hidden/`:** remove `.gitkeep` and write deterministic `unittest` or `pytest` test files that verify every requirement in `instruction.md` and reject the weak session's failure mode.
- **`tests/test.sh`:** replace `CAP_TESTS="tests.test_example"` and set `CAP_LANGUAGE`, `CAP_TEST_RUNNER`, `CAP_IMPORT_ROOTS`, and `CAP_TESTS`. Leave `tests/verify.sh` and `tests/run_tests.py` **byte-for-byte identical** to `evals/harbor/task-template/from-pr/tests/` (enforced by unit tests).
- **`solution/solve.sh`:** start with `cd "${CAP_APP:-/app}"` and use **relative paths only** (e.g. `git apply --whitespace=nowarn <<'PATCH' ... PATCH`) to reproduce the good session's fix.
- **`solution/weak.sh`:** start with `cd "${CAP_APP:-/app}"` and use **relative paths only** to reproduce the weak session's flawed output (delete this file if no weak session was provided).
- **`tests/expected_tests.json`:** `{"tests": [...]}` listing every test ID that passes under `solution/solve.sh`—for example `["tests.test_rate.T.test_positive"]` for `unittest` or `["tests/test_rate.py::T::test_positive"]` for `pytest`. You can auto-populate this on Linux via `--record-expected` in Step 3.
- **`tests/metrics.json` (optional, required when `request.json` includes `"metrics"`):** maps 1–10 metric names (`^[a-z0-9][a-z0-9_]{0,63}$`) to `{"description": "<plain <=200 chars>", "tests": ["<test_id>", ...]}`. Group the hidden tests by what each metric measures; every metric must list at least one test ID present in `tests/expected_tests.json`. `tests/verify.sh` emits `"metric.<name>"` pass shares (`0.0..1.0`) beside `reward` and `integrity` (or omits them fail-closed if `integrity == 0` or `tests/metrics.json` is invalid).

## Step 3: Lint, AST solvability advisory, and 3-point proof
1. **Lint:**
   ```bash
   HARBOR_TELEMETRY=0 harbor lint evals/harbor/tasks/<team-or-repo>/session-<slug>
   ```
   Fix every finding.
2. **AST public-symbol advisory check** (also printed as warnings by `prove_three_point.py`):
   ```bash
   PYTHONPATH=evals/harbor python3 -m cap_harbor.solvability evals/harbor/tasks/<team-or-repo>/session-<slug>
   ```
   Reviews every new public function, class, or constant imported/called in `tests/hidden/` that is absent from `environment/base/` and not named in `instruction.md`. Advisory only — clarify `instruction.md` whenever a hidden test expects a specific new public API name.
3. **Run the 3-point proof locally** (on Linux / GNU coreutils, matching the Databricks Sandbox; pass `--record-expected` the first time to write `tests/expected_tests.json`):
   ```bash
   python3 evals/harbor/task-template/from-session/tests/prove_three_point.py \
     evals/harbor/tasks/<team-or-repo>/session-<slug>
   ```
   - Passes only if `good` scores `1` (`integrity = 1`), `weak` (when present) scores `< 1` (`integrity = 1`), and `nop` scores `0` (`integrity = 1`).
   - If `weak` scores `1`, tighten `tests/hidden/` (and clarify the requirement in `instruction.md` if needed) until `weak` fails cleanly.
4. **Prove on Databricks:** deploy `bundles/evals` and run `cap_harbor_regression` with `agent=oracle,attempts=1` (must score `1`) and `agent=nop,attempts=1` (must score `0`). Record all three scores in the task's `README.md`.

## Step 4: Suite profile, margin, and hold-out split
When adding session-derived tasks to a suite under `evals/harbor/suites/<name>.yaml`:
- Always create `<name>.profile.yaml` next to it with `anchors: []` (unless explicit regression anchors are listed), an explicit `margin` (default `0.10`), a non-empty `margin_rationale`, and `work_types` matching every task's `[task] name`. Without `margin`, candidate runs cap at amber `No breakage` and can never reach `Safe` or `Better`; omitting `anchors` applies the 2-fail bar to every task on 15+ trial baselines.
- Hold out roughly **30%** of your tasks (at least **2 tasks**, so `gate.py` can compute a confidence interval) in a sibling hold-out suite (`<name>-holdout.yaml` + `<name>-holdout.profile.yaml`) that you do **not** inspect while tuning prompts, skills, or rules—run the hold-out only for final rollout sign-off to prevent overfitting.
