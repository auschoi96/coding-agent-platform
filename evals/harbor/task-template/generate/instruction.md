Read `/app/input/SKILL.md`, `/app/input/request.json`, `/app/input/examples/`, and `/app/input/template/`.

Create a single self-contained, deterministic Harbor task in `/app/output/replace-with-task-slug/` following `SKILL.md`:
- Copy `/app/input/template/` as your starting point; leave `tests/verify.sh` and `tests/run_tests.py` byte-for-byte unchanged.
- Do NOT include `tests/prove_three_point.py`, symlinks, binary files, secrets, personal data, or network fetches.
- Keep `FROM ubuntu:24.04`, `/opt/cap-base.sha256`, `/opt/cap-base`, `artifacts = ["/app"]`, `environment_mode = "separate"`, empty `[verifier.env]`/`[solution.env]`/`[environment.env]`, and `mcp_servers = []`.
- Start `solution/solve.sh` (and `solution/weak.sh` if a weak/bad/partly example is staged) with `cd "${CAP_APP:-/app}"` and use relative paths only.
- Populate `tests/expected_tests.json` with the exact test IDs that pass under `solution/solve.sh`.
