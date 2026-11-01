# Evidence: M2, Claude Code policy tiers (2026-11-01)

## Scope (Austin, 2026-11-01)
- Claude standard tier first (drop-in + container acceptance tests), then the strict tier. Carry-overs fold in where they fit.
- Codex requirements move to M3.
- Eval sandboxes get kit policy from the Harbor provider, which installs the kit drop-ins at trial start.
- The eval-start `400` gets about 30 minutes once the drop-ins are in sandboxes.
- No `ug` smart routing, so the standard tier sets `allowManagedHooksOnly` (see below for why the two conflict).

## What `ug` v0.2.1 already does to Claude Code settings
All paths are in `databricks/unity-gateway@5f72236`.
- **`User-Agent`.**
  - Outside MDM mode, `ug` writes `User-Agent: ucode/<ug version> claude/<claude version>` into `ANTHROPIC_CUSTOM_HEADERS`. The gateway's parser keys on the leading `ucode/<v> <agent>/<v>` (`src/ucode/telemetry.py`, `agents/claude.py` L554–561).
  - Its MDM template hard-codes `User-Agent: ucode/managed claude/managed` (`scripts/mdm/claude-code.mobileconfig` L69). The kit's drop-in copied that line.
  - Effect: all 72 `cap-probe` Claude Code rows in `system.ai_gateway.usage` (2026-10-31/11-01) have `agent_version = ""` and surface `ucode/managed claude-code`.
  - Eval rows from Claude Code's own `User-Agent` carried the real version (surface `claude-code sdk-cli`, 2.1.312).
- **Built-in `WebSearch` is denied.** The gateway rejects Claude Code's hosted `web_search_20250305` server tool with HTTP 400, so `ug` adds a bare `permissions.deny: ["WebSearch"]`, which removes the tool from the model's context (`agents/claude.py` L639–652).
  - It registers its own stdio MCP server `web_search` instead (`ug mcp web-search`). That server calls the workspace gateway's Responses endpoint (`/ai-gateway/codex/v1/responses`) with a GPT model's native web search (`mcp_web_search.py` L1–10, L145).
- **Managed-only hooks turn off smart routing.** Smart routing installs its hooks in a per-launch `--settings` file. `ug` warns when managed settings set `allowManagedHooksOnly` or `disableAllHooks`: "smart-routed launches will run unrouted" (`agents/claude.py` L262–264, L2114–2129). The kit's coding-agent config doesn't enable smart routing today.
- **`allowedMcpServers` merge.** When `ug` writes the managed file itself (root mode, not MDM), it appends a `serverName` entry for each server it delivers to the administrator's `allowedMcpServers` (`agents/claude.py` L1960–1966). In MDM mode the kit's drop-in has to list them. Today those are `system-ai-genie_one_mcp` (`ug mcp-proxy`) and `web_search`.
- **The context window for org model IDs.** `ug` appends Claude Code's `[1m]` hint only to model IDs it recognizes as Opus or Sonnet 4.6+ (`agents/claude.py` L706–720). An org service name like `cap_gateway.coding_default` doesn't match, so Claude Code assumes 200k (`m1-client-e2e.md`).
- **MDM mode writes no OS-managed file.** The bootstrap runs `ug configure` without root and writes only local settings. OS-managed enforcement is the administrator's profile or drop-in (`scripts/mdm-bootstrap.sh` L72–80).

## Claude Code 2.1.312 behavior the tiers rely on
Read from the shipped binary (`@anthropic-ai/claude-code@2.1.312`; numbers are byte offsets into it), then confirmed in the container where marked.
- **Drop-in merge.** `managed-settings.json` is read first, then `managed-settings.d/*.json` sorted by name, skipping dotfiles. Merging is a deep merge (≈239891596, 239894238): objects such as `env` merge per key, later files win on scalars, and arrays concatenate (customizer at 239939679). Sources merge the same way (user, project, local, flag, policy), so a managed `permissions.deny` adds to user rules rather than replacing them; deny beats allow (container).
- **Managed `env` beats the shell.** Each settings source's `env` is assigned onto `process.env`, policy last (≈243532290). Container: a shell `ANTHROPIC_BASE_URL=http://127.0.0.1:9` and the same value in user settings were both ignored.
- **A user `ANTHROPIC_AUTH_TOKEN` outranks `apiKeyHelper`** (242433883). Container: with the token exported, the call failed with gateway 401 (fails closed). A user `ANTHROPIC_API_KEY` is used in `-p` mode (`apiKeySource: ANTHROPIC_API_KEY`). The routing file therefore sets both to `""` in managed `env`; after that, both were ignored (`apiKeySource: apiKeyHelper`, call succeeded).
- **Bypass.** `permissions.disableBypassPermissionsMode: "disable"` (239660756). At startup a requested `bypassPermissions` mode (`--dangerously-skip-permissions` or `--permission-mode bypassPermissions`) is skipped and the session falls back to `default` (243423186). Container: both flags gave `permissionMode: default`, and the Bash write was refused.
- **Managed-only switches.**
  - `allowManagedHooksOnly` (239705971): only managed hooks and hooks of managed-enabled plugins run.
  - `allowManagedMcpServersOnly` (239708778): `allowedMcpServers` comes from managed settings only. Entries are exactly one of `serverName`, `serverCommand` or `serverUrl` (239664280).
  - `strictKnownMarketplaces` and `blockedMarketplaces` are read from policy settings only (243277460); an empty allowlist matches nothing.
  - `disableSideloadFlags` (239716687) rejects `--plugin-dir`, `--plugin-url`, `--agents` and non-SDK `--mcp-config`.
- **`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`** (239042581) turns off error reporting, `/bug` and `/feedback`, feature-flag fetches, the MCP directory and the updater. None of the code paths found gates model API calls.
- **Content flags.** `OTEL_LOG_USER_PROMPTS` and `OTEL_LOG_TOOL_DETAILS` are off unless set to `1`/`true`/`yes`/`on` (238740085). The tier leaves them unset: a managed value would also override the eval Job's `1`.
- **Unknown model IDs.** `CLAUDE_CODE_MAX_CONTEXT_TOKENS` sets one window for every unrecognized model ID (242395823). The kit leaves Claude Code's 200k assumption in place.
  - Only Sonnet 5.5's endpoint states its window (1M).
  - The Sonnet 5 fallback and both Haiku models don't, and one global value can't fit both org services.
- **Strict-tier candidates** (not in the standard tier):
  - `disableRemoteControl` (239702120), `remoteControlAtStartup`, `autoUploadSessions`;
  - `enableArtifact: false` (239703181);
  - `disableWorkflows` (239702339; it doesn't stop cloud Code Review or `/ultrareview`);
  - `allowManagedPermissionRulesOnly` (239707036);
  - `forceLoginMethod` (`claudeai`/`console`/`gateway`, 239718166);
  - `CLAUDE_CODE_DISABLE_WEB_FETCH`.

  No settings key was found for `--teleport`, `--cloud`, routines or Claude Tag; they need a claude.ai login, which `forceLoginMethod` may close. To be tested.

## Standard tier and routing changes
- **New `policies/claude/standard/managed-settings.d/60-cap-standard.json`:**
  - bypass mode off;
  - deny `WebSearch`, `Read`/`Edit` of `~/.databrickscfg` and `~/.databricks/**`, and `Bash(databricks auth token *)` / `Bash(ug auth-token *)`;
  - `allowManagedHooksOnly`, `allowManagedMcpServersOnly`;
  - `strictKnownMarketplaces: []`, `disableSideloadFlags`, `disableClaudeAiConnectors`;
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`.
- **`policies/claude/dev/managed-settings.d/50-cap-gateway.json`:**
  - no `User-Agent` override;
  - `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` set to `""`;
  - `allowedMcpServers`: `system-ai-genie_one_mcp` and `web_search`.
- **`clients/Dockerfile`** installs both directories.
- **`agent_version` is fixed on clients.** The first container run with the new routing file (2026-11-01 01:33 UTC) left `cap-probe` Claude Code rows with surface `claude-code sdk-cli` and `agent_version = 2.1.312`. The day before, every such row had `""`. The trade-off: rows no longer carry `ug`'s `ucode/` marker.

## Acceptance in a fresh client container (as `cap-probe`, 2026-11-01)
Rehearsed locally with `.github/workflows/policy-accept.yml` (all steps passed), plus the exploratory runs behind it:

| Check | Result |
|---|---|
| User `permissions.allow` + `--allowedTools 'Read(~/.databrickscfg)' 'Bash(cat *)'` vs the managed deny | `Read` refused ("File is in a directory that is denied by your permission settings"); `cat ~/.databrickscfg` refused ("Permission to use Bash with command cat ~/.databrickscfg has been denied"). The canary never appeared. |
| Shell and user-settings `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | Ignored: `apiKeySource: apiKeyHelper`, and the session succeeded through the gateway |
| User `SessionStart` hook | Didn't run. The control run, with `60-cap-standard.json` removed, did run it. |
| `--dangerously-skip-permissions`, `--permission-mode bypassPermissions` | `permissionMode: default`; the Bash write was refused |
| `claude mcp add --scope user rogue` | `Cannot add MCP server "rogue": not allowed by enterprise policy`. Genie One and `web_search` still connected. |
| `claude plugin marketplace add anthropics/claude-plugins-official` | `blocked by enterprise policy. No external marketplaces are allowed.` |
| `claude --plugin-dir /tmp` | `--plugin-dir is disabled by your organization's managed settings (disableSideloadFlags)` |
| Two bootstrap refreshes | Managed files (`/etc/claude-code/**`, `/etc/unitygateway/managed-settings.json`, the `mcpServers` `ug` registers) identical. `~/.ucode/state.json` differs only in a `discovered_at` timestamp. |
| `probes.yml` rehearsed under the tier | Passed: `ug claude` called Genie One without tool errors ("612 catalogs") |

## Eval sandboxes
- `cap_harbor/databricks_sandbox.py` takes `claude_settings_dirs` and installs those `*.json` files root-owned in `/etc/claude-code/managed-settings.d/` at trial start. `harbor_job.py --claude-settings`; the Job passes the standard tier, which `bundles/evals` syncs from `policies/claude`.
- **Harbor's `claude-code` agent defaults to `--permission-mode=bypassPermissions`** (`harbor@c23909f` `agents/installed/claude_code.py` L97–108), which the tier refuses. The Job now passes `permission_mode=dontAsk` and `allowed_tools=Bash,Read,Edit,Write,Glob,Grep,NotebookEdit,TodoWrite,Agent,WebFetch` (`harbor_job.py --agent-kwarg`).
  - Container check with that exact flag set: `permissionMode: dontAsk`, the Bash write ran, and `cat ~/.databrickscfg` was still refused.
  - The trial agent runs as root with sudo in the sandbox, so the tier shapes its behavior but can't stop a determined agent. That's acceptable for an eval.

## After merge (PR #16, `main` `82bcbd4`)
- **Deploy:** run `41265231396` updated `jobs.cap_harbor_regression`; the convergence plan showed 0 changes for all three bundles. The Job passes `--claude-settings …/policies/claude/standard/managed-settings.d`, `permission_mode=dontAsk` and the tool allowlist, and the bundle folder holds `policies/claude/standard/managed-settings.d/60-cap-standard.json`.
- **Oracle run `262561501544134`:** 4/4 (reward 1.0 for hello-world, cap-fix-median, fix-git and large-scale-text-editing), `rewards` task succeeded. Each of the 4 trials logged `Installed Claude Code drop-ins … -rw-r--r-- 1 root root 583 … 60-cap-standard.json`, on replay and custom images alike.
- **Claude Code run `774881698855069`** (`coding_default`): 4/4 in 346 s; M1's run `414952700495004` was 3/4. That's one run per side, so it isn't a measured change. `rewards` logged 4 feedback values.
  - Every trial's `init` shows `permissionMode: dontAsk`, and no tool call was refused.
  - `apiKeySource` is `apiKeyHelper` on replay trials (the platform's file) and `none` on custom-image trials (Harbor's bearer token).

## The eval-start `400` (time-boxed, 2026-11-01)
- **Where it shows up.** In `system.ai_gateway.usage`, every 400 since 2026-10-30 comes from Harbor-driven sessions:
  - 4 from `cap-eval` on 2026-10-31, on both image types;
  - 2 from the spike's developer runs.

  None of the roughly 200 `cap-probe` client sessions produced one. The M1 rows show the 400 coming from the destination (`routing_information` attempt 1 `claude-sonnet-5-5`, status 400), on `POST /ai-gateway/anthropic/v1/messages?beta=true`.
- **Cause, reproduced** in the client container with the kit drop-ins removed and Harbor's environment set by hand (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, every model alias set to `coding_default`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `IS_SANDBOX`), `--debug`:
  - `API error (attempt 1/11): 400 … Unexpected value(s) advanced-tool-use-2025-11-20 for the anthropic-beta header`
  - then `[ToolSearch] HTTP 400 refusing the tool search beta (advanced-tool-use-2025-11-20); sending the request again without deferred tools. ENABLE_TOOL_SEARCH=false avoids the refused request`.

  Setting the Haiku alias to `coding_fast` didn't change this.
- **What avoids it:**

  | Added to Harbor's environment | API errors |
  |---|---|
  | `ANTHROPIC_CUSTOM_HEADERS: x-databricks-use-coding-agent-mode: true` only | none |
  | `CLAUDE_CODE_USE_GATEWAY=1` (with or without `ENABLE_TOOL_SEARCH=true`) | one 400, a different one: `"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort"` (Claude Code doesn't recognize the org model ID) |
  | Header + `CLAUDE_CODE_USE_GATEWAY=1` + `ENABLE_TOOL_SEARCH=true` (the client drop-in's values) | the same thinking 400, once |

- **Usage rows (2026-11-01 01:30–03:00):**
  - **Claude Code run `774881698855069`:** 4 sessions, 4 `400`s (2 on replay trials, 2 on custom-image trials), the same as M1. The header isn't in evals yet.
  - **The reproductions are logged.** The 5 `cap-probe` `400`s at 02:36:12–02:37:23 are runs A, B, C, D and F; run E left none.
  - **Real client sessions with the kit drop-ins** (01:33–02:37) had 64 Claude Code `200`s and no `400`. So F's thinking 400 comes from the hand-built environment. The likely cause is Harbor mapping the Haiku alias to `coding_default` under gateway mode, which is inferred, not verified.
- **Fix for evals (next):** send `x-databricks-use-coding-agent-mode: true` from eval sandboxes too.
  - It has to be a drop-in, not a Harbor env var: on default-image sandboxes the platform's `managed-settings.json` sets `ANTHROPIC_CUSTOM_HEADERS` (with its static `User-Agent`), and managed `env` beats process env.
  - A drop-in overrides that key on both image types, which also removes the platform's static `User-Agent` there (gap 22).
- **After the fix (PR #17, run `155902081922764`, 4/4; both drop-ins installed in every trial):**
  - **`agent_version` is right in sandboxes now.** All 17 `cap-eval` rows carry `claude-cli/2.1.312 (external, sdk-cli)` and `agent_version 2.1.312`, including default-image trials, where the platform's static `User-Agent` used to apply (gap 22).
  - **The `400`s went from 4 to 2.** Both remaining ones are on the replay trials, `hello-world` (session `9cca697c…`) and `cap-fix-median` (`e9e6f9e1…`), from destination `claude-sonnet-5-5`. These trials use the default image with the platform's `managed-settings.json`. The custom-image trials (`fix-git`, `large-scale-text-editing`) had none.
  - **Open (time-box used up):** which key in the platform's file causes the remaining `400`. The likely candidate, unverified, is the `thinking.type.enabled` 400 from reproduction D, which showed up whenever `CLAUDE_CODE_USE_GATEWAY=1` was set and Harbor mapped every alias to `coding_default`. To check: read the platform file in a default-image sandbox.
- **Also seen:** on the default image, the platform's own `apiKeyHelper` (`ug auth-token … --use-pat --profile DEFAULT`) fails in every trial (`--use-pat: no personal access token available for profile 'DEFAULT'`). Claude Code then uses Harbor's `ANTHROPIC_AUTH_TOKEN`.

## Strict tier (step 2, 2026-11-01)
- **Baseline under the standard tier, with no claude.ai sign-in on the machine:**
  - `claude remote-control`: "You must be logged in to use Remote Control … only available with claude.ai subscriptions".
  - `--cloud x`: refused ("not a cloud session ID or URL"; starting a new one needs a TTY and a claude.ai session).
  - `--teleport`: exited 1.
  - The session's tool list has no Artifact tool.

  These features need a claude.ai account; nothing reaches them through the gateway.
- **Claude Code's login pins can't be combined with gateway auth.**
  - `forceLoginMethod` takes `claudeai`, `console` or `gateway`, where `gateway` is Anthropic's "Cloud gateway OIDC device flow" (239718166).
  - With `"gateway"` set, every session refuses to start, `-p` included: "Administrator policy requires a Cloud gateway sign-in on this machine, but this session is configured with an API key from the apiKeyHelper … a helper key cannot satisfy it".
  - With only `forceLoginOrgUUID` set, `-p` fails too: "forceLoginOrgUUID / forceLoginMethod target first-party OAuth and should be removed from this machine's managed settings".
  - Without either pin, `claude auth login` starts a claude.ai OAuth flow (`claude.com/cai/oauth/authorize…`). So no managed setting keeps a user from signing in to a personal claude.ai account, which `--teleport`, `--cloud` and `ultrareview` need (gap 38).
- **`policies/claude/strict/managed-settings.d/70-cap-strict.json`:**
  - `allowManagedPermissionRulesOnly`;
  - `disableRemoteControl`, `remoteControlAtStartup: false`;
  - `autoUploadSessions: false`;
  - `enableArtifact: false`.
- **Container checks** (dev routing + standard + strict, as `cap-probe`; rehearsed with `policy-accept.yml`, all steps passed):
  - `-p` still runs through the gateway (`apiKeySource: apiKeyHelper`).
  - `claude remote-control`: "Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`)".
  - `ultrareview --trust-workspace`: "Ultrareview is currently unavailable".
  - A `Bash(touch *)` allow rule from user settings and from `--allowedTools` was ignored ("needs approval"), and the file wasn't created. Headless use under the strict tier therefore needs managed allow rules. The probes, which pass `--allowedTools`, stay on the standard tier.
