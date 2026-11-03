# policies/codex/

Codex CLI managed files. Codex reads one system config and one requirements file, so they don't merge like Claude Code's drop-ins:

| File | Linux path | macOS (`com.openai.codex` profile) |
|---|---|---|
| `<env>/managed_config.toml` | `/etc/codex/managed_config.toml` | `config_toml_base64` |
| `standard/requirements.toml` | `/etc/codex/requirements.toml` | `requirements_toml_base64` |
| `<env>/model-catalog.json` | `/etc/codex/model-catalog.json` | the same path, installed by the MDM package |

`managed_config.toml` outranks user config and `-c` flags. `ug` writes the routing (provider, base URL, auth command, model, model
catalog) to the user's `~/.codex/`. In MDM mode it writes nothing under `/etc/codex/`, so these files are the administrator's.

**Model catalog.** `ug` gives Codex default metadata for a UC service name (a 32k window and reasoning effort `none`), and GPT models
reject `none` with a `400` (gap 39). `<env>/model-catalog.json` holds the backing model's entry from Codex's own bundled catalog,
renamed to the org service, and the standard tier's `model_catalog_json` makes Codex use it. Users can still choose the effort.
- **How it was built:** `dev/model-catalog.json` is `codex debug models --bundled` (Codex 0.166.0, Apache-2.0) entry `gpt-6.1-sol`, with
  `slug`, `display_name`, `description`, `visibility` and `priority` changed. The `ultra` effort is removed because the gateway's model
  accepts only `low` to `max`.
- **When to rebuild it:** whenever the Codex pin or a Codex model service in the coding-agent config changes. The file must list every
  Codex model service the config enables.

`standard/requirements.toml` is the standard tier:
- approval policies `untrusted`/`on-request`/`never` and sandbox modes `read-only`/`workspace-write`. Disallowed user or `-c` values fall
  back to allowed ones. `--dangerously-bypass-approvals-and-sandbox` and `-s danger-full-access` refuse to start.
- An MCP allowlist: servers not listed are disabled. Codex matches the command string exactly, and `ug` writes a per-user absolute path,
  so `dev/managed_config.toml` re-defines the `ug`-delivered servers with `command = "ug"`, and the allowlist matches that. Removing a
  server from the coding-agent config therefore also means removing it there.
- Managed hooks only, remote control off, no update check at startup, marketplaces restricted, no OTel metrics export, no feedback
  uploads to OpenAI (`[feedback] enabled = false`).

**Vendor telemetry.** The kit keeps its record in MLflow on Databricks, so Codex's OpenAI analytics and feedback uploads are off. Codex
0.166.0 can pin `feedback` from requirements (the standard tier) but has no requirements key for `analytics`, so each environment's
`managed_config.toml` sets `[analytics] enabled = false`; copy that table into any new environment's file. Checked with Codex's own
`config/read` (app-server): with the kit files both stay `false` after a user sets them to `true` in `~/.codex/config.toml` and with
`-c`; without the kit files the user's `true` wins.

`.github/workflows/policy-accept.yml` checks the tier as a user in a fresh client container.
