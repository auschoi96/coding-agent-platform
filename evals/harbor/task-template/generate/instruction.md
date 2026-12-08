Read `/app/input/SKILL.md`, `/app/input/request.json`, `/app/input/examples/`, and `/app/input/template/`.

Create a single self-contained, deterministic Harbor task in `/app/output/replace-with-task-slug/` following `SKILL.md`:
- Copy `/app/input/template/` as your starting point; leave `tests/verify.sh` and `tests/run_tests.py` byte-for-byte unchanged.
- Prefer `Write`/`Edit` with full `/app/output/replace-with-task-slug/...` paths when authoring or editing files under `tests/` and `solution/` instead of Bash heredocs or `sed -i`.
- Do NOT include `tests/prove_three_point.py`, symlinks, binary files, secrets, personal data, or network fetches.
- Keep `FROM ubuntu:24.04`, `/opt/cap-base.sha256`, `/opt/cap-base`, `artifacts = ["/app"]`, `environment_mode = "separate"`, empty `[verifier.env]`/`[solution.env]`/`[environment.env]`, and `mcp_servers = []`.
- Start `solution/solve.sh` (and `solution/weak.sh` if a weak/bad/partly example is staged) with `cd "${CAP_APP:-/app}"` and use relative paths only.
- Populate `tests/expected_tests.json` with the exact test IDs that pass under `solution/solve.sh`.
- If `request.json` includes a non-empty `"metrics"` list, group your hidden tests by those exact requested metric names and write `tests/metrics.json` mapping each metric name (`^[a-z0-9][a-z0-9_]{0,63}$`) to `{"description": "<plain <=200 chars>", "tests": ["<test_id>", ...]}` where every metric has at least one test ID from `tests/expected_tests.json`. Do not write `tests/metrics.json` if `"metrics"` is empty or absent.
- Keep the neutral **Evaluation rules** preamble from `/app/input/template/instruction.md` at the top of `instruction.md` (telling the agent to work only within `/app` and not inspect or probe hidden grading directories, Sandbox credentials, or external solution sources).
