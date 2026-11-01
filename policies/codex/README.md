# policies/codex/

Codex CLI managed files. Codex reads one system config and one requirements file, so they don't merge like Claude Code's drop-ins:

| File | Linux path | macOS (`com.openai.codex` profile) |
|---|---|---|
| `<env>/managed_config.toml` | `/etc/codex/managed_config.toml` | `config_toml_base64` |
| `standard/requirements.toml` | `/etc/codex/requirements.toml` | `requirements_toml_base64` |

`managed_config.toml` outranks user config and `-c` flags. `ug` writes the routing (provider, base URL, auth command, model, model
catalog) to the user's `~/.codex/`. In MDM mode it writes nothing under `/etc/codex/`, so these files are the administrator's.

`dev/managed_config.toml` fixes the org model service's metadata. `ug` gives a UC service name a 32k context window and reasoning
effort `none`, and GPT-6.1 Sol rejects `none` with a `400`. Setting the effort here pins it for every user. Evidence:
`docs/evidence/m3-codex-skills.md`.

`standard/requirements.toml` is the standard tier:
- approval policies `untrusted`/`on-request`/`never` and sandbox modes `read-only`/`workspace-write`. Disallowed user or `-c` values fall
  back to allowed ones. `--dangerously-bypass-approvals-and-sandbox` and `-s danger-full-access` refuse to start.
- An MCP allowlist: servers not listed are disabled. Codex matches the command string exactly, and `ug` writes a per-user absolute path,
  so `dev/managed_config.toml` re-defines the `ug`-delivered servers with `command = "ug"`, and the allowlist matches that. Removing a
  server from the coding-agent config therefore also means removing it there.
- Managed hooks only, remote control off, no update check at startup, marketplaces restricted, no OTel metrics export.

`.github/workflows/policy-accept.yml` checks the tier as a user in a fresh client container.
