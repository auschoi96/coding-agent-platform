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

## UC skills on this workspace: blocked by default storage (2026-11-01)
- **Publishing the demo skill** `marketplace/skills/cap-kit-check` to `cap_skills_beta` as the developer: the create call succeeded, but the
  Files API upload of `SKILL.md` failed with `501 NotImplemented: The requested operation is not supported for this skill's storage location.`
  The empty skill was deleted afterwards.
- **Cause, a known product limitation:** skill files don't support Databricks-managed default storage, which uses DMK encryption. The kit
  catalog's storage root is the Databricks-managed `s3://dbstorage-prod-01zhx/…` (`m1-preflight.md`). The schemas have no storage root of their
  own, and skills take the first managed root they find (schema, then catalog, then metastore).
  - AWS returns this 501 (`FILES_API_OPERATION_NOT_SUPPORTED_FOR_STORAGE`); AIGOV-619 made Azure and GCP return the same (merged 2026-10-16).
  - DMK support for skills is tracked in AIGOV-421 and XTA-18623. On 2026-10-15 an engineer said it "should be coming in a few weeks" (internal
    Slack).
- **Correction to M1:** the pre-flight check "skills schema managed storage: OK" covered `create-skill` only, which provisions storage. Uploading
  and downloading files is what fails.
- **Possible workaround here:** this workspace has its own external location, `serverless-sandbox-q5b80g-ext-role-…-el-qruqn0`
  (`s3://serverless-sandbox-q5b80g-ext-s3-…/`). It's owned by the FE vending-machine SP, and the developer has `ALL_PRIVILEGES` on it. Skills
  schemas with a managed location there would use customer storage instead of default storage.

## Codex model catalog instead of a pinned effort (gap 39, 2026-11-01)
- `policies/codex/dev/model-catalog.json` is Codex 0.166.0's bundled `gpt-6.1-sol` entry (`codex debug models --bundled`). Only `slug`
  (the org service), display name, description, visibility and priority changed. The `ultra` level is removed, since the gateway accepts
  only `low` through `max`. The source entry: context 272000, default effort `low`, base instructions 21769 characters.
- The standard tier's `model_catalog_json = "/etc/codex/model-catalog.json"` makes Codex use it, over the catalog `ug` writes. The managed
  config no longer sets the effort or the context window.
- **Container check** (as `cap-probe`): bootstrap rc=0, with "codex responded".
  - With no effort set, `exec` returned `ok`. Earlier, the same unset effort went out as `none` and got the 400.
  - With a user `-c model_reasoning_effort="high"`, `exec` returned `ok` with effort `high`, so users choose the effort again.

## Genie One through Codex (resolved, 2026-11-01)
- **The earlier "no Genie tools" result came from the test harness.** Codex starts MCP servers with only the listed `env_vars`
  (`DATABRICKS_BEARER`, `DATABRICKS_BEARER_COMMAND`, `DATABRICKS_CONFIG_FILE`). The test's bearer command needed `UG_WORKSPACE_HOST` and the
  client credentials, so `ug mcp-proxy` failed ("curl: (3) URL rejected: No host part in the URL", from Codex's debug log). Developers use
  `ug`'s token cache, and CI uses a static `DATABRICKS_BEARER`, so neither hits this.
- **With a static bearer**, Codex loads Genie One's tools and calls `genie_ask`. Codex then asks before every MCP tool call, and under
  `approval: never` (`exec`) the call fails: "MCP tool call requires approval, but approval policy is never".
- **A per-call opt-in works:** with `-c 'mcp_servers.system-ai-genie_one_mcp.default_tools_approval_mode="approve"'` (values `auto`, `prompt`,
  `writes`, `approve`; `codex-rs/config/src/mcp_types.rs`), `mcp: system-ai-genie_one_mcp/genie_ask (completed)`. The kit's managed entry
  doesn't pre-approve Genie, matching Claude Code, where the probe passes `--allowedTools`.
- `probes.yml` gained this Codex Genie call. A local rehearsal passed every step.

## UC skills parked (Austin, 2026-11-01)
- **The workspace's external location doesn't work either.** Both empty skills schemas were re-created with managed locations under
  `s3://serverless-sandbox-q5b80g-ext-s3-…/cap-skills/`. The skill create then succeeded, but the upload failed: "Failed to get credentials:
  the AWS IAM role in the Unity Catalog credential is not configured correctly".
  - A read-only `validate-storage-credentials` on that external location fails `ASSUME_ROLE` and `READ` (403).
  - File events fail because the role lacks `s3:GetBucketNotification`.
  - The location and its credential were provisioned by the FE vending-machine SP.
- **Reverted:** both schemas were re-created on the catalog's default storage, matching `bundles/core`, and the empty test skill was deleted.
- **Docs vs. internal sources:**
  - The public docs ("Skills support in Unity Gateway", "Govern skills", "Create and share Unity Gateway Skills") require only that a schema
    "resolve to a managed storage location". They don't say that skill files fail on Databricks-managed default storage.
  - Internal sources do: AIGOV-421, AIGOV-619 and XTA-18623.
  - The docs' publish flow matches what was tried here: create, Files API upload, finalize.
- **To resume**, either Databricks ships DMK support for skill files (then the current schemas work as they are), or FE infra fixes the
  external location's IAM role (then use the `skills_storage_root` bundle variable, stashed as `m3-skills-bundles`). The demo skill is
  `marketplace/skills/cap-kit-check` (untracked), and the publisher is `~/.cap-dev/scripts/publish_skill.py`.
