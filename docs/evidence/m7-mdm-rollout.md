# M7: rollout to developer machines with MDM (2026-11-09)

The Databricks page [Roll out coding agents with MDM](https://docs.databricks.com/aws/en/ai-gateway/coding-agent-rollout) (Beta, updated
2026-11-06) is now the documented fleet path. This file records what the kit checked before adding it as `docs/quickstart.md` step 8,
"With MDM", beside the existing path, kept as "Without MDM" for adopters who have no MDM (Austin, 2026-11-09).

## What the page is, in source
- The page's provisioning script is `databricks/unity-gateway` `scripts/mdm/macos-provision.sh` byte for byte (whitespace-insensitive
  diff, empty). The file is the same blob (`98c2179`) at `83d9e3b` and at `main` `41eb5b5` (2026-11-09); sha256
  `cb611d9dcb1977a46fbb15724ad30272ad757971b3191f48a1b721ee2635f592`.
- It replaced `scripts/mdm-bootstrap.sh` on 2026-10-30 (#1357, two days after v0.2.1), and the `.mobileconfig` templates are gone.
  `mdm-bootstrap.sh` ran `ug configure` without writing the agents' machine-wide files and installed `ug` under root's home, which other
  users can't run (#1357's description).
- It needs `ug` changes that no release has: #1340 (headless `ug configure` writes `apiKeyHelper` and `ANTHROPIC_BASE_URL`, 2026-10-29)
  and #1410 (`--global` writes only machine-wide settings, 2026-11-04). So the kit pins `ug` at `83d9e3b` on this path (reports
  `0.2.1+71.g83d9e3b`), and keeps v0.2.1 on the path without MDM.
- It installs `ug` from the default branch on every run (`uv tool install --force "git+$UG_REPO"`, no parameter for a version). The kit's
  one-line edit pins it (custom-code register); after the edit the sha256 is
  `8e67dc6994fb63b88041f2b4de40fb7395614ddb24604ae4a9796d286e5ce489` and `bash -n` passes.
- #1409 (read-only scopes, merged 2026-11-05) said "Don't merge yet: … model discovery returns nothing with narrower scopes". No later
  `ug` commit addresses it; the check below shows it works now.
- Codex reads `/etc/codex/requirements.toml` and `/etc/codex/managed_config.toml` on every Unix, macOS included
  (`openai/codex@rust-v0.166.0` `codex-rs/config/src/loader/mod.rs` L113-121).

## The provisioning SP and its scopes
SP `cap-provisioning` (dev: id `75541390156389`, application `cc63f8c8-b32c-41ff-87fa-8b4c7c31ffc0`), created by the developer as admin.
Terraform (`var.provisioning_client_id`) gives it the workspace-access entitlement, `USE_CATALOG`, `USE_SCHEMA` on `cap_gateway` and
`EXECUTE` on the three org services: plan 6 to add, applied, second plan exit 0. In the kit's workspace the developer owns the services
(gap 46), so `cap-ci` can't grant on them and the developer applied it, as for `coding_codex` on 2026-11-02. One 30-day secret, scopes
`ai-gateway:read` and `unity-catalog:read`, is in UC secret `cap_secrets.cap_provisioning_oauth` (expires 2026-12-09).

With that secret (`~/.cap-dev/tmp/mdm-rollout/scope-check.py`, status codes only):

| Request | Result |
|---|---|
| Token with `scope=all-apis` | 403 `Scopes 'all-apis' are not assigned to the client` |
| Token with `scope=ai-gateway:read unity-catalog:read` | 200 |
| `GET /api/ai-gateway/v2/coding-agent-configs` | 200, 1 config |
| `GET /api/2.1/unity-catalog/model-services?parent=schemas/system.ai` | 200, 40 services on page 1 |
| `GET /api/2.1/unity-catalog/model-services?parent=schemas/<catalog>.cap_gateway` | 200, the three org services |
| `GET /ai-gateway/anthropic/v1/models` | 200, 20 models, none of them the org services |
| `POST /ai-gateway/anthropic/v1/messages`, `/ai-gateway/mlflow/v1/chat/completions`, `/ai-gateway/codex/v1/responses` | 403 `Provided OAuth token has scope(s) [ai-gateway:read] that cannot send a POST request to this endpoint` |

So the secret in every device's MDM policy can read the config and list models, and can't spend tokens.

## The flow on Linux (client container)
The script is macOS-only (gap 60), so the kit ran the same steps on Linux in `cap/client-e2e` (built from this branch: Claude Code
2.1.312, Codex 0.166.0, Databricks CLI 1.23.0 preinstalled, as an MDM package would), with
`~/.cap-dev/tmp/mdm-rollout/path-a-linux.sh` (local, not kit code): `ug` at `83d9e3b` in the script's shared layout (`UV_TOOL_DIR`,
`UV_TOOL_BIN_DIR=/usr/local/bin`, uv-managed Python under `/usr/local/unity-gateway`), a read-scoped `cap-provisioning` token, and
`ug configure --global --workspace <host> --agents claude,codex </dev/null` as root. Then a non-root user `dev` without sudo launched with
`UG_SKIP_OS_SETTINGS=1`; `cap-probe`'s token stood in for the developer's own sign-in, since a container has no browser.

Kit files installed first, as the quickstart says: Claude `55-cap-mcp.json` and `60-cap-standard.json` (not `50-cap-gateway.json`); Codex
`managed_config.toml`, `model-catalog.json`, and `requirements.toml` with the MCP command changed to `/usr/local/bin/ug`.

| Check | Result (run 2, 2026-11-09) |
|---|---|
| `ug configure --global` as root | exit 0; "Coding Agents: Claude Code, Codex", "MCPs: 1" |
| Files | `/etc/claude-code/managed-settings.json`, `/etc/codex/managed_config.toml`, `/etc/unitygateway/managed-settings.json`, all `root:root 644`; no per-user files under `/root` |
| Claude managed settings | `apiKeyHelper: /usr/local/bin/ug auth-token --host <host>`, base URL, `availableModels` = the two Claude org services, `User-Agent: ucode/0.2.1+71.g83d9e3b claude/2.1.312 (…)` (gap 36 doesn't apply here) |
| Codex managed config | `ug` kept the kit's `[analytics] enabled = false` and comments, added its provider (`/ai-gateway/codex/v1`, auth command `/usr/local/bin/ug auth-token … --browser-login`) and rewrote the Genie One entry to `command = "/usr/local/bin/ug"` |
| `ug claude -p` / bare `claude -p` as `dev` | both answered on `cap_gateway.coding_default` |
| `claude --dangerously-skip-permissions` asked to `touch` a file | the file wasn't created (standard tier: default mode) |
| `claude mcp list` as `dev` | only `ug`'s `web_search`: Genie One is an internal service, which Claude Code can't get on this path (gap 59) |
| `ug codex exec` as `dev` | answered on `coding_codex` |
| `ug codex exec --dangerously-bypass-approvals-and-sandbox` | refused by requirements |
| `codex mcp list` as `dev` | `system-ai-genie_one_mcp` with `/usr/local/bin/ug` |
| Machine-wide files after the launches, and after a second root run (the next day's policy) | unchanged (sha256), second run exit 0 |

Run 1 had removed the kit's Codex files; Codex then failed with "Could not build the managed Codex model catalog locally", because the
standard tier's `model_catalog_json` points at `/etc/codex/model-catalog.json`. With the file in place it works: install all three Codex
files on this path.

**Gap 59 in detail.** Claude Code's machine-wide `managedMcpServers` takes remote HTTP servers with OAuth only, so `ug` writes a
service there only when the service's `config.source_connection` is a user-OAuth connection (`mcp.py` L1133-1172,
`agents/claude.py` L1092-1095 at `41eb5b5`); other services would go to user scope, which `--global` skips. `GET
/api/2.1/unity-catalog/mcp-services/system.ai.genie_one_mcp` returns `source_connection: null` (an internal service, like `dbsql`),
while `system.ai.github` has a connection. So on this path Claude Code gets connection-backed MCP services only, at `83d9e3b` and at
`41eb5b5`; Codex gets every service. The workspace's CIMD support and Claude Code's published OAuth client (both present) aren't the
cause. Skills don't reach the machine on this path either (gap 62).

## Not tested
- The macOS script itself: it installs machine-wide as root, and the kit's rules keep that off the developer's laptop. `bash -n` only.
- The browser sign-in of a real developer, and Jamf's parameter passing.
- `UG_SKIP_OS_SETTINGS=1` unset: `ug`'s guide says a launch may then try to update the machine-wide files with sudo and stop.
