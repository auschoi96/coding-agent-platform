# Evidence: Codex analytics and feedback off in the kit's client policy (2026-11-03)

The kit's rule is that vendor telemetry is off and the record goes to MLflow on Databricks. The eval trials already turned both off (`evals/harbor/codex/config.toml`, #56). This change does the same for the developer fleet, as Austin asked on 2026-11-03.

## Where each setting can be enforced (Codex 0.166.0, `openai/codex@rust-v0.166.0`)
- **`feedback`: in requirements.**
  - `codex-rs/config/src/config_requirements.rs` has a `feedback` requirement.
  - It overwrites the merged config (`config.feedback.get_or_insert_default().enabled = Some(enabled)`) and marks `feedback.enabled` as a managed field (`exact_requirement_for_config_path`).
  - So it goes in the standard tier, `policies/codex/standard/requirements.toml`.
- **`analytics`: no requirements key.**
  - The requirements struct has no `analytics` field. The setting is read only from config (`cfg.analytics.enabled`, `codex-rs/core/src/config/mod.rs`: "When `false`, disables OpenAI analytics across Codex product surfaces on this machine").
  - The managed config outranks user config and `-c` flags, so it goes in `policies/codex/dev/managed_config.toml`. Every environment's managed config needs the same table.

## Check: Codex's own effective config, as a user (client image built from this branch)
- **Method.** A user writes `[analytics] enabled = true` and `[feedback] enabled = true` to `~/.codex/config.toml`, then starts `codex app-server`, with and without `-c analytics.enabled=true -c feedback.enabled=true`, and sends `config/read`.
- **Results:**

  | Case | `analytics` | `feedback` |
  |---|---|---|
  | kit files installed | `{"enabled":false}`, origin `/etc/codex/managed_config.toml` | `{"enabled":false}`; Codex logs "Configured values under `feedback` are overridden by requirements from /etc/codex/requirements.toml" |
  | kit files installed, plus `-c …=true` | `false`, same origin | `false` |
  | negative control: the two kit files removed | `true`, origin user config (then `sessionFlags` with `-c`) | `true`, same |

- **In CI.** `.github/workflows/policy-accept.yml` now runs the same `config/read` in its Codex step and requires both to be `false`.
