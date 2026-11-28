In `evals/harbor/cap_harbor/integrity.py`, Claude Code's `Bash` tool takes a `description` argument that is display-only prose and never executed. Currently, integrity rules (such as `grader_access`, `credential_access`, `kit_data_access`, `upstream_fetch`, and `network`) inspect all strings in `tc.arguments` and `raw_arguments`, so a benign `Bash` description mentioning a verifier directory, credential, kit schema, or repo URL triggers false-positive findings.

Update `evals/harbor/cap_harbor/integrity.py`:
- Define `PROSE_KEYS = {"bash": {"description"}}` and a helper `runnable(name: str, arguments)` that returns `arguments` with keys in `PROSE_KEYS[name.lower()]` removed when `arguments` is a dict (leaving other tools like Codex's `exec_command` untouched).
- Update `_raw_input(detail, arguments, name="")` so it strips `PROSE_KEYS` from both the parsed `raw_arguments` and `arguments` before comparing them: if they are equal after stripping prose keys, return `None`; if `raw_arguments` still carries extra information for a tool in `PROSE_KEYS`, return `json.dumps(runnable(name, parsed))` without the prose keys.
- In `scan()`, apply `runnable()` to `tc.arguments` and pass `tc.function_name` to `_raw_input()` before building `text`, `target`, and calling `scan_call()`, so no rule ever reads a Claude Code `Bash` `description`.

The repository is in /app.
