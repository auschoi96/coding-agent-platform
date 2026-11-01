# policies/claude/

Claude Code managed-settings drop-ins. Claude Code reads `managed-settings.json` and then every `managed-settings.d/*.json` in name order;
later files win on scalars, objects merge per key, and arrays concatenate (Claude Code 2.1.312). The directory is `/etc/claude-code/` on
Linux and `/Library/Application Support/ClaudeCode/` on macOS (macOS fleets put the same keys in the MDM profile instead).

| File | What it holds | Install on |
|---|---|---|
| `<env>/managed-settings.d/50-cap-gateway.json` | Routing for one workspace: gateway URL, `apiKeyHelper`, org models, the MCP servers the coding-agent config delivers. It blanks `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` because a user-set token outranks `apiKeyHelper`. | Developer machines |
| `eval/managed-settings.d/50-cap-eval-gateway.json` | The gateway's coding-agent-mode header for eval trials. Without it the upstream model rejects Claude Code's tool-search beta header with a `400` at the start of every session. It also replaces the static `User-Agent` the platform's own file sets on default-image sandboxes. | Eval sandboxes |
| `standard/managed-settings.d/60-cap-standard.json` | The standard tier. No bypass mode; deny `WebSearch` (the gateway rejects its hosted tool, and `ug` supplies a `web_search` MCP server) and reads or edits of Databricks credentials; managed hooks and MCP allowlist only; no marketplaces until the kit marketplace exists; no `--plugin-dir`/`--agents`/`--mcp-config`; no claude.ai connectors; no non-essential traffic or auto-update. | Developer machines and eval sandboxes |
| `strict/managed-settings.d/70-cap-strict.json` | The strict tier, on top of standard: only managed permission rules apply (user-settings and `--allowedTools` rules are ignored, so headless use needs managed allow rules); Remote Control off; no session upload to claude.ai; no Artifact tool. | Opt-in, for fleets that need it |

Eval sandboxes get the eval file and the tier files (the Harbor provider installs them per trial), not the workspace routing file: their
base URL and token come from the eval Job, because custom task images have no `ug` for the `apiKeyHelper`.

The routing file doesn't set a `User-Agent`. `ug`'s MDM template sets a static `ucode/managed claude/managed`, which leaves
`agent_version` empty in `system.ai_gateway.usage`; Claude Code's own `User-Agent` carries its real version.

Claude Code's login pins (`forceLoginMethod`, `forceLoginOrgUUID`) can't be used with the gateway: with either one set, every session refuses
the `apiKeyHelper` key. So no managed setting stops a user from signing in to a personal claude.ai account, which is what `--teleport`,
`--cloud` and `ultrareview` need. Block Anthropic's sign-in endpoints at the network layer where that matters.

`.github/workflows/policy-accept.yml` tries to undo each setting as a user, in a fresh client container, on every PR that touches this
directory. Evidence: `docs/evidence/m2-claude-tiers.md`.
