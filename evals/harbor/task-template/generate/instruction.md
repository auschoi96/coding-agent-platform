Read `/app/input/SKILL.md`, `/app/input/request.json`, `/app/input/examples/`, and `/app/input/template/`.

Create a single self-contained, deterministic Harbor task in `/app/output/replace-with-task-slug/` following `SKILL.md`:
- Copy `/app/input/template/` as your starting point; leave `tests/verify.sh` and `tests/run_tests.py` byte-for-byte unchanged.
- Prefer `Write`/`Edit` with full `/app/output/replace-with-task-slug/...` paths when authoring or editing files under `tests/` and `solution/` instead of Bash heredocs or `sed -i`.
- Do NOT include `tests/prove_three_point.py`, symlinks, binary files, secrets, personal data, or network fetches.
- Keep `FROM ubuntu:24.04`, `/opt/cap-base.sha256`, `/opt/cap-base`, `artifacts = ["/app"]`, `environment_mode = "separate"`, empty `[verifier.env]`/`[solution.env]`/`[environment.env]`, and `mcp_servers = []`.
- Size task limits in `task.toml` to fit the task's toolchain, test suite, and original session size (see `task_limits` in `/app/input/request.json`): template defaults are `agent.timeout_sec = 900.0`, `verifier.timeout_sec = 300.0`, `cpus = 1`, `memory_mb = 2048`, `storage_mb = 10240`. Keep defaults for small Python tasks, or raise them within allowed bounds (`agent.timeout_sec` 60–3600, `verifier.timeout_sec` 30–1800, `build_timeout_sec` 60–1800, `cpus` 1–8, `memory_mb` 512–16384, `storage_mb` 1024–32768) for heavier builds, larger repos, or longer sessions so resource caps do not masquerade as agent failures.
- Start `solution/solve.sh` (and `solution/weak.sh` if a weak/bad/partly example is staged) with `cd "${CAP_APP:-/app}"` and use relative paths only.
- Populate `tests/expected_tests.json` with the exact test IDs that pass under `solution/solve.sh`.
- If `request.json` includes a non-empty `"metrics"` list, group your hidden tests by those exact requested metric names and write `tests/metrics.json` mapping each metric name (`^[a-z0-9][a-z0-9_]{0,63}$`) to `{"description": "<plain <=200 chars>", "tests": ["<test_id>", ...]}` where every metric has at least one test ID from `tests/expected_tests.json`. Do not write `tests/metrics.json` if `"metrics"` is empty or absent.
