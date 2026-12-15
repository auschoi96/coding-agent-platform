# policies/codex/

Codex CLI managed files. Codex reads one system config and one requirements file, so they don't merge like Claude Code's drop-ins:

| File | Path (Linux and macOS) |
|---|---|
| `<env>/managed_config.toml` (rendered) | `/etc/codex/managed_config.toml` |
| `<env>/requirements.toml` (rendered) | `/etc/codex/requirements.toml` |
| `<env>/model-catalog.json` (rendered) | `/etc/codex/model-catalog.json` |

The three rendered files are an environment's own: Terraform renders them from `config/<env>/coding-agent-config.json` and `kit.yaml`
(`infra/terraform/workspace/modules/client-files`) and publishes them to the clients volume under these paths. `standard/requirements.toml`
is a file here, shared by every environment: the installer's fallback when the volume has no `<env>/requirements.toml`, and the client
image's and eval trials' tier.

A macOS `com.openai.codex` configuration profile (`config_toml_base64`, `requirements_toml_base64`) outranks these files, but `ug` no longer
ships profile templates and writes the files itself on the MDM path, so the kit uses the files.

`managed_config.toml` outranks user config and `-c` flags. Without MDM, `ug` writes the routing (provider, base URL, auth command, model,
model catalog) to the user's `~/.codex/` and nothing under `/etc/codex/`, so these files are the administrator's.

**With MDM** (`docs/quickstart.md` step 8), `ug configure --global` runs as root and writes the routing and the MCP servers into
`/etc/codex/managed_config.toml` itself. It keeps the keys it doesn't own, so install the kit's file first: its
`[analytics] enabled = false` survives, and `ug` replaces its MCP entries with ones that run the shared `/usr/local/bin/ug`. Install the
environment's `requirements.toml` with that command in its allowlist (`perl -pe 's#^command = "ug"$#command = "/usr/local/bin/ug"#'`), or Codex disables
the servers. Checked in the client container with `ug` at `83d9e3b` (`docs/evidence/m7-mdm-rollout.md`).

**Model catalog.** `ug` gives Codex default metadata for a UC service name (a 32k window and reasoning effort `none`), and GPT models
reject `none` with a `400` (gap 39). `<env>/model-catalog.json` holds a compatible entry derived from Codex's bundled catalog,
renamed to the org service, and the standard tier's `model_catalog_json` makes Codex use it. Users can still choose the effort.
- **How it was built:** the entry template `infra/terraform/workspace/modules/client-files/templates/codex-models/databricks-gpt-6-1-sol.json.tftpl`
  is `codex debug models --bundled` (Codex 0.166.0, Apache-2.0) entry `gpt-6.1-sol`, with `visibility` and `priority` changed, and
  `slug`, `display_name` (`kit.yaml`'s `model_labels`) and `description` filled in per environment. The `ultra` effort is removed because the gateway's model
  accepts only `low` to `max`.
- **GPT-6.2 Sol compatibility.** Codex 0.166.0 has no dedicated GPT-6.2 Sol entry. The kit uses the GPT-6.1 Sol profile for both
  destinations of `coding_codex`, with the GPT-6.2 Sol description and without the GPT-6.1 announcement. The catalog keeps the same
  context limits and reasoning options when the service falls back.
- **When to rebuild it:** whenever the Codex pin (`codex` in `config/<env>/client.json`) changes. A Codex model service on another
  backing model needs that model's entry as a new template in `codex-models/` (named for the model, as `bundles/core` routes to it):
  without one, Terraform's plan stops and names the service.

`<env>/requirements.toml` is the standard tier (its template, `infra/terraform/workspace/modules/client-files/templates/codex-requirements.toml.tftpl`, keeps the same rules as
`standard/requirements.toml`, a test checks):
- approval policies `untrusted`/`on-request`/`never` and sandbox modes `read-only`/`workspace-write`. Disallowed user or `-c` values fall
  back to allowed ones. `--dangerously-bypass-approvals-and-sandbox` and `-s danger-full-access` refuse to start.
- An MCP allowlist: servers not listed are disabled. Codex matches the command string exactly, and `ug` writes a per-user absolute path,
  so the rendered `managed_config.toml` re-defines the `ug`-delivered servers with `command = "ug"`, and the allowlist matches that. Both
  are rendered from the coding-agent config's `mcp_servers.names`, so adding or removing a server there changes both.
- Managed hooks only, remote control off, no update check at startup, marketplaces restricted, no OTel metrics export, no feedback
  uploads to OpenAI (`[feedback] enabled = false`).

**Vendor telemetry.** The kit keeps its record in MLflow on Databricks, so Codex's OpenAI analytics and feedback uploads are off. Codex
0.166.0 can pin `feedback` from requirements (the standard tier) but has no requirements key for `analytics`, so each environment's
`managed_config.toml` sets `[analytics] enabled = false` (its template carries it for every environment). Checked with Codex's own
`config/read` (app-server): with the kit files both stay `false` after a user sets them to `true` in `~/.codex/config.toml` and with
`-c`; without the kit files the user's `true` wins.

`.github/workflows/policy-accept.yml` checks the tier as a user in a fresh client container.
