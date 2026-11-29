# Evidence: Restoring Codex Evals (`cap-harbor-codex`, 2026-11-29)

Design approved on `2026-11-29` (`codex-evals-design-agy.md`, pinned at `openai/codex@rust-v0.166.0` tag SHA
`593389380740f7b4762771573c447ccfdc59742f` and Harbor `v0.26.0` commit `3cb627394b95d3ae605f31e0d694edf508cf4b7b`).

## What Was Blocked and How It Is Solved

| Blocker | Prior state | Solution in this PR |
|---|---|---|
| **(a) Credentials in Sandbox** | `cap-eval` bearer token exported into `OPENAI_API_KEY`, `DATABRICKS_BEARER`, and MCP `env_http_headers` | Trial `/etc/codex/managed_config.toml` uses Codex `0.166.0` native `[model_providers.cap_gateway.auth]` (`ModelProviderAuthInfo`, `codex-rs/protocol/src/config_types.rs:567-601`) and MCP `http_headers_helper` (`codex-rs/config/src/mcp_types.rs:411`, `codex-rs/rmcp-client/src/http_headers.rs:43-566`), both reading `/run/lakebox/databrickscfg` via `SANDBOX_TOKEN_COMMAND` at call time. `CapCodexAgent` never accesses `model_connection`, writes no `auth.json`, and unsets `OPENAI_API_KEY`/`CODEX_API_KEY`/`DATABRICKS_BEARER`. |
| **(b) Gap 64 (`/etc/codex/managed_config.toml` + shim)** | Default-image Sandboxes ship `/etc/codex/managed_config.toml` (layer #2, beating `-c` and `$CODEX_HOME/config.toml`) and a `/usr/local/bin/codex` `ucode-shim` wrapping `codex-cli 0.171.0` | `DatabricksSandboxEnvironment._install_codex_settings()` atomically replaces `/etc/codex/managed_config.toml` (root-owned `0644`) and installs `/etc/codex/model-catalog.json` + `/etc/codex/requirements.toml`. `CapCodexAgent` installs pinned `@openai/codex@<version>` under `/opt/cap-codex` and invokes `/opt/cap-codex/node_modules/.bin/codex` directly, never hitting `/usr/local/bin/codex`. |
| **(c) Gap 47 (Harbor bypass flag)** | Harbor v0.26.0 `Codex.run()` hard-codes `--dangerously-bypass-approvals-and-sandbox`, which `policies/codex/standard/requirements.toml` refuses | `CapCodexAgent(Codex)` (`evals/harbor/cap_harbor/codex_agent.py`) launches Codex with `--sandbox workspace-write -c 'approval_policy="never"'` under the standard tier (and `--dangerously-bypass-approvals-and-sandbox` only when `--variant no-policy-tier`). `harbor_job.py` adapts `policies/codex/standard/requirements.toml` to exact Streamable HTTP URL MCP identities (`[mcp_servers.<name>.identity] url = "..."`). |

`cap-harbor-codex` (`bundles/evals/resources/jobs.yml`) stays **manual-only** (no schedule, no `cap-evals-on-change` trigger) until opted in.

---

## Zero-Token Sandbox Proofs (2026-11-29, `harness-sandbox-test`, Default Image)

All three proofs ran on `harness-sandbox-test` (`7474655965767547`) under the admin U2M profile, with **0 model tokens**
(local `127.0.0.1` mock HTTP servers inside the Sandbox only), zero SP secrets on the laptop, zero printed tokens (8-hex
SHA-256 prefix comparisons only), and every Sandbox deleted in `finally:` and confirmed absent via `list_sandboxes()`.

### P1 — Gap 64 Overwrite & 35-Minute Token-Refresh Persistence (`sandboxes/cap-codex-p1-d1806b`)
- **Pre-overwrite (`t=0s, 10s, 60s`):**
  - Default image ships `/usr/local/bin/codex` (`ucode-shim`, POSIX shell wrapper for `/usr/local/libexec/codex-package/bin/codex`, `codex-cli 0.171.0`), `/usr/local/bin/node` (`v24.22.1`), `/usr/local/bin/npm`, `/usr/bin/bwrap`, Linux kernel `6.18.60`.
  - `/etc/codex/managed_config.toml` (`0644`, inode `262253`) present with key paths `model_provider`, `model_providers.Databricks.{auth.*,base_url,http_headers.User-Agent,name,wire_api}`, and `mcp_servers.system-ai-genie_one_mcp.*` (key names only recorded).
- **Overwrite (`18:09:00Z`):** Atomically replaced `/etc/codex/managed_config.toml` as root (`0644`, inode `262239`, mtime `1795975739`, keys `analytics.enabled`, `model_provider`, `model_providers.cap_gateway.*`).
- **35.5-minute persistence across token refresh:**
  - `t+5m`, `t+10m`, `t+15m`, `t+20m`: `sentinel_intact=True`, `tok8=7f18f894`, `exp_minus_now` decreasing `3536s → 2046s`.
  - `t+25m`: `/run/lakebox/databrickscfg` **refreshed** (`tok8: 7f18f894 → 04282387`, `exp_minus_now: 2046s → 3549s`); `/etc/codex/managed_config.toml` **untouched** (`sentinel_intact=True`).
  - `t+30m`, `t+31m`, `t+35.5m` (`18:45:15Z`): `sentinel_intact=True`, unchanged inode `262239`, unchanged mtime `1795975739`, zero platform keys restored.
- **Cleanup:** Deleted at `18:45:16Z`; `list_sandboxes()` read back `remaining=[]`.

### P2 — Blocker (a) Call-Time Auth & 401 Refresh (`sandboxes/cap-codex-p23-338f12`)
- Installed pinned `@openai/codex@0.166.0` into `/opt/cap-codex-0166` (`added 2 packages in 7s`, `codex-cli 0.166.0`).
- Sandbox `/run/lakebox/databrickscfg` token prefix: `sha256_8=39999195` (`len=2276`).
- Ran `codex exec` with `OPENAI_API_KEY`, `CODEX_API_KEY`, `DATABRICKS_BEARER`, and `CAP_MCP_AUTHORIZATION` unset (`ENV_SECRET_NAMES=NONE`), no `auth.json` (`AUTH_JSON_EXISTS=no`), exiting `0` (`P2_OK`).
- **Model provider (`[model_providers.cap_gateway.auth]`):** `/v1/responses` call #1 carried `bearer_sha256_8=39999195` → mock returned `HTTP 401` → `BearerTokenRefresher` re-invoked helper (`MODEL_HELPER_CALLS=3`) and retried call #2 with `bearer_sha256_8=39999195` → `HTTP 200`. Sent Codex's own `User-Agent: codex_exec/0.166.0 (Ubuntu 24.4.0; x86_64) unknown (codex_exec; 0.166.0)`.
- **MCP `http_headers_helper`:** `/mcp` call #1 (`initialize`) sent a stale token (`sha256_8=dbeedb73`, `len=14`) → mock returned `HTTP 401` → Codex re-invoked `http_headers_helper` (`MCP_HELPER_CALLS=2`), fetched the fresh Sandbox token (`sha256_8=39999195`, `len=2276`), retried `initialize` (`HTTP 200`), completed `notifications/initialized` + `tools/list`, and registered `mcp__cap_mock` in the model tools.

### P3 — Blocker (c) `requirements.toml` + `--sandbox workspace-write` (`sandboxes/cap-codex-p23-338f12`)
- Installed `policies/codex/standard/requirements.toml` (adapted to exact URL identity for `cap-mock`) + `/etc/codex/model-catalog.json` (rendered from `databricks-gpt-6-1-sol.json.tftpl`), plus an unlisted `unlisted-mock` server in `managed_config.toml`.
- **Negative check (`exit=1`):** `codex exec --dangerously-bypass-approvals-and-sandbox` refused at startup (`approval_policy = "never" cannot be used because requirements do not allow sandbox_mode = "danger-full-access"`).
- **Positive check as `sandbox-agent` (`exit=0`) and as `root` (`exit=0`, matching Harbor `exec_as_agent`):** `--sandbox workspace-write -c approval_policy="never"` executed `exec_command`:
  - `/app/probe.txt` write **succeeded** (`RC_W=0`, `APP_PROBE=ok-workspace`);
  - `/etc/probe-blocked` write **blocked** (`RC_E=1`, `Read-only file system`, `ETC_PROBE=BLOCKED`).
- **MCP allowlist & model catalog:** `cap-mock` connected cleanly; `unlisted-mock` received **0 requests**. The `"Model metadata ... not found"` warning present in P2 disappeared cleanly once `requirements.toml` loaded `/etc/codex/model-catalog.json`.
- **Cleanup:** Deleted at `18:25:59Z`; `list_sandboxes()` read back `remaining=[]`.

---

## Open Follow-Ups (Not Executed Here)
1. **Prebuilt `-sandbox` image half of P1/P3:** `harness_sandbox_test_catalog.cap_images` currently has 0 pushed images. Once Austin authorizes pushing `cap-kit/py312-base:2026-11-28-sandbox` (built without `PIP_INDEX_URL`), re-run P1/P3 on that image to verify whether `bubblewrap` is needed in `evals/harbor/sandbox-image/Dockerfile` for `-sandbox` images.
2. **First live token-spending run (`cap-harbor-codex` on `suites/smoke.yaml`, 1 task × 1 attempt, `variant=acceptance:codex-restore`):** awaits release deploy, cost preview, and Austin's explicit yes.
