# Evidence: M1 step 4, fresh-container Claude Code end to end (2026-10-31)

Image `cap/client-e2e:dev` (`clients/Dockerfile`), with:
- `ubuntu:24.04` (arm64, digest `fe81560990fa…`);
- Node 22.14.0, Claude Code 2.1.312, Databricks CLI 1.23.0 (`databricks/setup-cli@9625fdd`, checksum-pinned);
- ug's `scripts/mdm-bootstrap.sh` from `databricks/unity-gateway@5f72236` (v0.2.1, sha256 `6503d39e…`);
- the kit drop-in `/etc/claude-code/managed-settings.d/50-cap-gateway.json`.

Identity: SP `cap-probe` (app `69f7ecab-d637-490c-b52c-090d4070ef12`). Its 30-day secret was minted straight into UC secret `cap_secrets.cap_probe_oauth` (Austin approved; expires 2026-11-30).

## Results
| Check | Result |
|---|---|
| ug's official bootstrap, unchanged | Exit 0. It installed `unity-gateway==0.2.1` from the pinned commit and verified the ephemeral SP token. `ug configure` read the published config ("Coding Agents: Claude Code · MCPs: 1 · Skills: none"), and the probe answered (`claude responded: Hi there, …`). |
| Bare `claude`, routed only by the kit drop-in (no `ug` wrapper) | `claude -p "Reply with exactly: ok"` returned `ok`, with `modelUsage` = `austin_choi_coding_agent_sandbox.cap_gateway.coding_default`. In an image without `ug`, Claude Code runs the drop-in's `apiKeyHelper` (`ug auth-token …`; "ug: not found"), which proves it reads `/etc/claude-code/managed-settings.d/`. |
| `ug claude` with the gateway MCP service | Claude Code on `coding_default` called `mcp__austin_choi_coding_agent_sandbox-cap_gateway-deepwiki__read_wiki_structure` through `ug mcp-proxy` → `/ai-gateway/mcp-services/…deepwiki` → DeepWiki. **DeepWiki rejected the call** (see gap 27 below).  Replaced by Genie One in PR #5 (below). |
| Usage attribution (`system.ai_gateway.usage`, ~20 min later) | `requester = 69f7ecab-…`, `requester_type = SERVICE_PRINCIPAL`. `MODEL_SERVICE` `cap_gateway.coding_default` (×2) and `coding_fast` (×1), with `coding_agent = claude-code`, `auth_mode = OAUTH`, status 200. `MCP_SERVICE` `cap_gateway.deepwiki`: 200 ×7, 202 ×3. `request_tags` is still empty (gap 3). |

## After PR #5: Genie One managed MCP instead of DeepWiki
- PR #5's plan comment showed `0 to add, 1 to change, 3 to destroy`. Merge apply run `41233910366`: `Apply complete! Resources: 0 added, 1 changed, 3 destroyed`, and the next plan is empty. Terraform destroyed the DeepWiki service about 2 s before it updated the config that still referenced it; the API didn't block that.
- Fresh container as `cap-probe`, against the new config:
  - bootstrap exit 0, "MCPs: 1 (system-ai-genie_one_mcp)", probe answered;
  - `claude mcp list` shows `system-ai-genie_one_mcp ✔ Connected` (plus ug's `web_search`);
  - `ug claude -p` on `coding_default` called `mcp__system-ai-genie_one_mcp__genie_ask` ×1 and `genie_poll_response` ×4, and Genie answered: 613 catalogs visible to `cap-probe`. Those are names visible through the shared FE metastore's grants, not data.
- No grant on `system.ai` was needed or made.

## Findings
- **Gap 27 corrected: the placeholder bearer doesn't work for DeepWiki.** The gateway forwards the connection's bearer upstream. DeepWiki serves `initialize`/`tools/list` either way, but `tools/call` with any `Authorization` header returns `"Authentication is not allowed on the public DeepWiki endpoint (mcp.deepwiki.com) … use the Devin MCP endpoint (mcp.devin.ai)"` (`isError: true`); without the header it works. The earlier evidence only tested `initialize`. So a public, unauthenticated MCP server can't be served through a UC MCP service today.
- **Default model.** Without a managed `model` and `ANTHROPIC_DEFAULT_OPUS_MODEL`, bare `claude` defaulted to `claude-opus-5-5`, which the gateway rejects. The drop-in now sets `model` = `coding_default` and maps the Opus, Sonnet and Haiku families to org services, as ug's template does for every family.
- **`--model` isn't enforced on the client (Claude Code 2.1.312, `-p` mode).** With managed `availableModels` + `enforceAvailableModels`, `claude -p --model system.ai.claude-opus-5-5` still sent `claude-opus-5-5`; the debug log only said "Fast mode unavailable: Opus 5.5 is not in your organization's allowed models". The **gateway** refused it: `403 'claude-opus-5-5' is no longer available. Use Unity Catalog model services.` Claude Code retried that 403 up to 11 times with backoff (about 2 minutes). The gateway is the enforcement point; the client allowlist is UX. **Correction (2026-11-01, `m4-omnigent.md`):** that 403 is the gateway retiring the bare name `claude-opus-5-5`, not enforcing the config's allowlist. `system.ai.claude-haiku-5-5` returns 200 for `cap-probe`, which has no kit grant on it. Server-side limits come from UC `EXECUTE` (top risk 4).
- **Unrecognized org model IDs.** Claude Code warns `doesn't recognize the model "…cap_gateway.coding_default", so it assumes a context window of 200k tokens`. Set the window for gateway model IDs in M2 (code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id).
- **ug adds its own MCP server.** `claude mcp list` shows `web_search: ug mcp web-search --managed-by-ucode` as well as the configured DeepWiki proxy. Note it for M2 policy (MCP allowlist).
- **Non-essential traffic.** The debug log shows `[Anthropic telemetry] Failed to check metrics opt-out status` (it tried to reach Anthropic). M2 should set the non-essential-traffic controls.
- **ug writes its settings to `~/.claude/ucode-settings.json`** and passes them at launch; it doesn't write `~/.claude/settings.json`. In headless mode it skipped `/etc/claude-code/managed-settings.json` ("no admin privileges were detected"), which is why the kit's drop-in is the enforcement layer for a bare `claude`.
- **Laptop-only:**
  - npm and PyPI public registries resolve to 127.0.0.1, so the build uses `npm-proxy.cloud.databricks.com` and the run uses `pypi-proxy.dev.databricks.com`.
  - Colima has no buildx, so the Dockerfile avoids BuildKit-only syntax.
  - `ug configure` installs the Databricks CLI with `sudo`, which a root container lacks, so the image pre-installs it.
