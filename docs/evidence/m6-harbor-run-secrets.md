# Evidence: the eval Job's token in Harbor's run files, and the fix (2026-11-03)

Found while designing the M6 results table: 24 of the 28 runs from before the fix held the eval Job's runtime token (cap-eval's, a
`dkea…` token) in plain text in the `harbor_runs` volume. The other four are the first Codex runs, from before trace export and
`DATABRICKS_BEARER` were added. Values were never printed; checks report paths, lengths and counts only.

## What was found
- **Where:** `config.json`, `lock.json` and `result.json`, at job and trial level, for both Jobs. Logs, trajectories and session files of the
  two trials scanned in full held none.
  - Claude Code trials: the agent env `OTEL_EXPORTER_OTLP_TRACES_HEADERS` (`Authorization=Bearer …`).
  - Codex trials: the agent env `DATABRICKS_BEARER`, and the `Authorization` header in the `config` kwarg's `otel.trace_exporter`.
- **Why Harbor's redaction missed it.** Harbor saves agent env through `templatize_sensitive_env`, which redacts only names matching
  `KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|AUTH` (`src/harbor/utils/env.py`, `src/harbor/models/trial/config.py` `_serialize_env`, at the pin
  `c23909f`). Neither variable name matches, and agent kwargs are saved as given.
- **Who could read it:** effective grants on the volume are `READ_VOLUME`/`WRITE_VOLUME` for cap-eval (the token's own identity) and `MANAGE`
  for cap-ci; four users have `READ_METADATA` only. The catalog owner and metastore admins can read it too. How long the token stays valid
  was not checked (it would mean using it).

## The fix (`evals/harbor/harbor_job.py`)
- **Agent env as references.** Credentials go to Harbor as `${VAR}` references (`OTEL_EXPORTER_OTLP_TRACES_HEADERS=${CAP_OTEL_TRACES_HEADERS}`,
  `DATABRICKS_BEARER=${DATABRICKS_TOKEN}`), with the values in Harbor's own process env. Harbor resolves them when it creates the agent
  (`src/harbor/agents/factory.py`: `extra_env = resolve_env_vars(config.env)`) and saves the reference. Checked locally against the pinned
  source before the runs: the saved env holds the references, the resolved env holds the values.
- **A scrub for what can't be a reference.** Codex takes OTLP headers only as a literal map (`OtelExporterKind::OtlpHttp.headers`,
  `codex-rs/config/src/types.rs` at `rust-v0.166.0`), so the Codex header stays a literal in the `config` kwarg. After Harbor exits, the
  orchestrator replaces the token with `<redacted>` in every output file before copying the run to the volume.

## Verification (regression suite, one attempt, branch deployed to dev as cap-ci)
| Run | Job | Trials | Files the scrub changed | Files in the volume with a token | Traces |
|---|---|---|---|---|---|
| `894726150253884` | `cap-harbor-regression` (Claude Code) | 4 of 4, no errors | 0 | 0 of 62 | 4 (59 spans); the rewards task found every session's trace |
| `409119913263325` | `cap-harbor-codex` | 4 of 4, no errors | 14 | 0 of 47 | 226 |

The saved env reads `${CAP_OTEL_TRACES_HEADERS}` and `${DATABRICKS_TOKEN}`; the Codex header reads `Bearer <redacted>`. Traces still land
because only the saved copies change, not what the sandbox receives.

## Not covered
- The token still reaches the sandbox (the agent needs it) and the Codex config still passes through the Harbor subprocess's argv and the
  task's local disk during the run.

## Runs before the fix
A read-only scan of the whole volume (1,908 files, 445 MB) found the token in 410 files in 24 runs, all `config.json`, `lock.json` or
`result.json`, and nothing JWT-shaped. A rescan after the verification runs (2,126 files) found the same 410 files and none in runs after the fix. A one-off local script (not kit code) rewrites those files with the token replaced and changes nothing else, so the
trial records the other evidence files cite stay in place.
