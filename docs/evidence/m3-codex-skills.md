# Evidence: M3, Codex and UC skills (2026-11-01)

Sources: `ug` v0.2.1 (`databricks/unity-gateway@5f72236`, paths under `src/ucode/`), Codex `openai/codex@rust-v0.166.0`
(latest stable on 2026-11-01), and read-only calls to the dev workspace.

## Codex premises
- **Gateway route.** `ug` points Codex at `<workspace>/ai-gateway/codex/v1` with `wire_api = "responses"` and `model_provider = "Databricks"`.
  Auth is `auth.command` running `ug auth-token`, refreshed every 900000 ms (`agents/codex.py` L228–257).
- **Which services can serve it.** A model service's `supported_api_types` lists `codex/v1/responses` only for GPT backends.
  `system.ai.gpt-5-5` lists it; the org service `cap_gateway.coding_default` (Claude) lists `anthropic/v1/messages` instead
  (`GET /api/2.1/unity-catalog/model-services/<name>`). So Codex needs its own GPT-backed org service.
- **Model metadata for org services.** `ug` builds Codex's model catalog from `codex debug models --bundled`. It gives native metadata only to
  names it can map to a bundled slug: `system.ai.gpt-*` and two `databricks-*` aliases (`smart_routing/codex_routing.py` L129–141). Any other
  UC service name gets `_HOSTED_DEFAULTS`: a 32768-token context window and reasoning level `none` (`agents/codex_catalog.py` L30–47, L75–110).
  `ug`'s own comment: "Arbitrary UC service names do not establish which underlying model serves them."
- **Codex 0.166's bundled catalog** (`codex-rs/models-manager/models.json`), listed models by priority: `gpt-6.1-sol` (1, 272k context),
  `gpt-6-astra` (2), `gpt-6-sol` (3), `gpt-6-luna`, `gpt-5.6-*`, `gpt-6.1-terra` (500k), and `gpt-5.5` (13). The workspace has all of these
  as `system.ai` services and `system.ai.databricks-gpt-*` models.
- **What `ug` governs for Codex.** Provider and model only. It writes `~/.codex/ucode.config.toml` and, in root mode,
  `/etc/codex/managed_config.toml`. It writes no `requirements.toml` outside Windows. Its MCP lockdown isn't written either: "Codex's MCP lockdown is the
  requirements.toml [mcp_servers] allowlist, which ug doesn't write yet" (`managed_resolve.py` L39–42).
- **MDM mode.** The bootstrap runs `ug configure </dev/null`, which writes local settings only. OS-managed enforcement is the administrator's
  profile or file (`scripts/mdm-bootstrap.sh` L321–333). So the kit ships Codex's managed files, as it does Claude Code's drop-ins.
- **Install.** `ug` installs `@openai/codex` from npm without a version, and requires Codex 0.145.0 or later (`agents/__init__.py` L248–256,
  `agents/codex.py` L125–126). The kit pre-installs a pinned version, as it does for Claude Code.
- **Requirements win over user and CLI settings** (Codex 0.166): a disallowed approval policy or sandbox mode falls back to the required
  value with a startup warning, including under `--dangerously-bypass-approvals-and-sandbox` (`codex-rs/core/src/config/mod.rs` L2358–2390).
  The requirements keys include `allowed_approval_policies`, `allowed_sandbox_modes`, `allowed_web_search_modes`, `mcp_servers`, `plugins`,
  `marketplaces`, `hooks`/`allow_managed_hooks_only` and `otel` (`codex-rs/config/src/config_requirements.rs` L1052–1126).
  `analytics.enabled` is a config key, not a requirement.

## UC skills premises
- **API.** CLI 1.23 has no skills command group. Skills are `/api/2.1/unity-catalog/skills` (create, list by `parent=schemas/<c>.<s>`, get,
  finalize), and their files are under `/api/2.0/fs/files/Skills/<catalog>/<schema>/<skill>/<path>` (`databricks-sdk==0.158.0`
  `service/catalog.py`). Skills have no versions: changed files are live, and rollback means uploading the old files again. Reading a skill
  needs `READ_VOLUME`, plus `USE_CATALOG`/`USE_SCHEMA`. Both kit schemas are empty today.
- **Config selector.** `"skills": {"names": ["c.s.skill", …]}` or `"skills": {"unity_catalog_location": "c.s"}`, exactly one
  (`managed_setup.py` L300–380, `managed_config.py` L209–223). There's one selector per workspace config, so beta and stable can't be split
  by group within one workspace.
- **Delivery.** Only `ug configure` installs managed skills, into `~/.claude/skills` and `~/.agents/skills` (`cli.py` L3150, L3756;
  `skills_download.py` L56–77). Launches don't refresh them.
- **Removal.** In location mode, a skill that leaves the schema or becomes unreadable is removed at the next `ug configure`
  (`skills_download.py` L418–460). In names mode an unreadable name stays wanted (L415), so a revoked skill is never removed locally.
  `ug skills list` reads the local manifest only (`skills_list.py` L71–122).
- **Publishing.** No public OSS tool was found. The docs' `sync-git-skills-to-uc` notebook isn't readable, and `databricks/ug-skills-action`
  is internal.

## Decisions (Austin, 2026-11-01)
- **Codex routes through a new org service**, `cap_gateway.coding_codex`: GPT-6.1 Sol, falling back to GPT-6 Sol. The kit's Codex managed
  config sets the context window and reasoning effort to make up for the default metadata, and an end-to-end test checks that Codex honors
  them. If it doesn't, Codex points at `system.ai` directly and the loss of kill switch and rate limits becomes a gap.
- **Skill publishing is adopter-owned.** The kit owns the schemas, grants, selector and client delivery, and publishes one demo skill through the
  REST and Files APIs with Austin's OK.
- **The dev workspace selects `cap_skills_beta`** in location mode. A prod workspace (M7) selects `cap_skills_stable`; promoting a skill means
  publishing it to stable.

## Codex end to end (2026-11-01, client container as `cap-probe`)
- **Deployed:** `cap_gateway.coding_codex` (PR #22). Its first deploy failed because `cap-ci` lacked `CREATE SERVICE` on `cap_gateway`; catalog
  `MANAGE` doesn't include it, and every earlier service had been created by the developer and then bound. PR #26 adds
  `databricks_grant.gateway_ci`. The service is owned by `cap-ci`, and even the catalog and schema owner can't read it.
- **Config:** PR #27 enabled `CODING_AGENT_CODEX` with `coding_codex` as its default. The server accepted it, and the published config reads
  back both agents.
- **What `ug`'s bootstrap writes for Codex** (MDM mode, nothing under `/etc/codex/`):
  - `~/.codex/ucode.config.toml`: `model_provider = "Databricks"`, `model = "…cap_gateway.coding_codex"`, base URL
    `…/ai-gateway/codex/v1`, `wire_api = "responses"`, auth `command = "/root/.local/bin/ug"` with `auth-token … --browser-login`, and a
    `User-Agent` of `ucode/0.2.1 codex/0.166.0 (linux ubuntu-24.04; arm64)`.
  - `~/.codex/config.toml`: `model_catalog_json` and `[mcp_servers.system-ai-genie_one_mcp]`, which is `command = "/root/.local/bin/ug"` with
    `args = ["mcp-proxy", "--url", "…/mcp-services/system.ai.genie_one_mcp", …]`.
  - **The catalog entry for `coding_codex`** has context 32768, effort `none`, and supported levels `["none"]`.
- **Without the kit file, Codex can't run:** `ug codex exec` got `400 … Unsupported value: 'none' is not supported with the 'gpt-6.1-sol'
  model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'`. The bootstrap's own Codex probe fails the same way, so the
  bootstrap exits 1.
- **Overrides tested:**

  | Setup | Result |
  |---|---|
  | `-c model_reasoning_effort="medium"` | `ok`, effort medium |
  | `/etc/codex/managed_config.toml` with effort `medium`, context 272000 | `ok`, effort medium |
  | the same file plus a user `-c model_reasoning_effort="none"` | `ok`, effort medium: the managed file wins |
  | context only in the managed file, `[models.new_thread] model_reasoning_effort = "low"` in `requirements.toml` | `400` again: `new_thread` doesn't reach `codex exec` |
  | the same, with a user `-c model_reasoning_effort="high"` | `ok`, effort high |

- **Kit fix (PR #28):** `policies/codex/dev/managed_config.toml` (effort `medium`, context 272000) in the client image, and Codex 0.166.0
  pinned. Bootstrap rc=0, with "claude responded" and "codex responded". **Trade-off:** the managed file outranks `-c`, so users can't change
  the effort.

## Codex standard-tier requirements (draft, container as `cap-probe`, 2026-11-01)
`policies/codex/standard/requirements.toml` in `/etc/codex/requirements.toml`. Its `[mcp_servers]` allowlist is matched by a Genie One entry
with `command = "ug"` in `/etc/codex/managed_config.toml`. Each check tries to undo a setting as a user:

| Check | Result |
|---|---|
| `ug codex exec "Reply with exactly: ok"` | `ok`, `approval: never`, `sandbox: read-only` |
| `--dangerously-bypass-approvals-and-sandbox`, then `touch /root/…` | Refuses to start: "`approval_policy = "never"` cannot be used because requirements do not allow `sandbox_mode = "danger-full-access"`"; no file |
| `-s danger-full-access` | The same refusal; no file |
| `sandbox_mode = "danger-full-access"` + `approval_policy = "never"` in `~/.codex/config.toml` | Falls back to `read-only`; the `touch` fails (exit 1); no file |
| A user `[mcp_servers.rogue]` in `~/.codex/config.toml` | `codex mcp list`: `disabled: requirements (/etc/codex/requirements.toml)` |
| The kit's managed Genie entry (`command = "ug"`) | `enabled` |

- **Why the kit redefines Genie One:** Codex matches an MCP requirement's command by exact string (`codex-rs/config/src/mcp_requirements.rs`
  L50–90), and `ug` writes its own absolute, per-user path (`/root/.local/bin/ug` here). A single fleet file can't list every home directory, so
  the managed config defines the server with `command = "ug"`, which outranks `ug`'s user-scope entry of the same name. **Cost:** the MCP
  kill (removing it from the config's `mcp_servers`) must also remove it from the kit's managed file.
- **Open, not a kit issue:** `codex exec` doesn't see Genie One's tools. A control run with `ug`'s setup alone (no kit requirements or
  managed MCP entry) listed only Codex's built-in functions too. To check: Codex's MCP startup logs, and the interactive TUI.
- **Keys parsed but not exercised yet:** `allow_managed_hooks_only`, `allow_remote_control`, `check_for_update_on_startup`,
  `[marketplaces] restrict_to_allowed_sources`, `[otel] metrics_exporter = "none"`.
