# policies/codex/

Codex CLI managed files. Codex reads one system config and one requirements file, so they don't merge like Claude Code's drop-ins:

| File | Linux path | macOS (`com.openai.codex` profile) |
|---|---|---|
| `<env>/managed_config.toml` | `/etc/codex/managed_config.toml` | `config_toml_base64` |
| `requirements.toml` (planned) | `/etc/codex/requirements.toml` | `requirements_toml_base64` |

`managed_config.toml` outranks user config and `-c` flags. `ug` writes the routing (provider, base URL, auth command, model, model
catalog) to the user's `~/.codex/`. In MDM mode it writes nothing under `/etc/codex/`, so these files are the administrator's.

`dev/managed_config.toml` fixes the org model service's metadata. `ug` gives a UC service name a 32k context window and reasoning
effort `none`, and GPT-6.1 Sol rejects `none` with a `400`. Setting the effort here pins it for every user. Evidence:
`docs/evidence/m3-codex-skills.md`.
