# Harnesses and how far the kit governs each

The kit governs every harness `ug` launches as far as that harness allows, and says how far that is. Server-side controls (Unity
Gateway, grants, rate limits, the kill switch) apply to any harness whose traffic goes through the org model services; client-side
controls need the harness's own managed settings. "Tested" means the kit's own checks exercised it (evidence under `docs/evidence/`).

## Controls by harness
| Control | Where it's enforced | Claude Code | Codex | Copilot CLI, Cursor Agent, Gemini CLI, OpenCode, Kilo, Pi |
|---|---|---|---|---|
| Models through the gateway's org services, launched and signed in by `ug` | Client (`ug`) and gateway | Tested (`m1-client-e2e.md`) | Tested (`m3-codex-skills.md`) | `ug` launches them; not tested by the kit |
| Per-user rate limits, usage rows, kill switch (`EXECUTE` revoked) | Gateway, server-side | Tested (`m2-kill-switch.md`) | Usage rows tested; same grants | Applies to their gateway traffic; not tested |
| Model allowlist from the coding-agent config | Client (`ug`), plus `EXECUTE` grants on the org services | Tested | Configured; enforcement not separately tested | Not tested |
| Kit standard policy tier (no bypass mode, managed hooks and MCP servers only, credential files unreadable; Claude Code: no bundled skills) | Managed settings | Tested on every policy PR (`policy-accept.yml`, `m2-claude-tiers.md`) | Tested (`policies/codex/standard/requirements.toml`, `policy-accept.yml`) | None: no kit tier yet |
| Rollout with MDM (`ug configure --global` as root, developers launch with `UG_SKIP_OS_SETTINGS=1`) | MDM policy + `ug` | Routing, models and tier tested on Linux in the client container; only connection-backed MCP services, no skills (gaps 59, 62); macOS script `bash -n` only (`m7-mdm-rollout.md`) | Routing, models, MCP server, tier and analytics-off tested the same way | `ug` writes only Claude Code's and Codex's machine-wide files; not available |
| Rollout without MDM (the kit's installer and updater, `clients/install.sh`; best effort: a developer with `sudo` can undo it, the server-side rows still apply) | Installer + user-level updater (every 15 minutes) + `ug` | Pins, `ug configure` (with `UG_SKIP_OS_SETTINGS=1`: no machine-wide ug file), routing, MCP allowlist and the standard tier tested on Linux in CI (`installer.yml`: refusals without a terminal, a real call, an update that changes nothing, an update after a pin change, a second user, a takeover with both uninstalls, `--uninstall` and `--uninstall-machine`); the schedule and macOS not run (`docs/evidence/m14-installer.md`) | Pins, the Codex files as published (Genie One enabled) and a real call, tested the same way | `ug` launches them; the installer installs only Claude Code and Codex |
| Kit strict tier | Managed settings | Tested (`m2-claude-tiers.md`) | None | None |
| Traces: T0 usage rows / the unified trace table (every gateway request, prompts and replies) / T2 content-rich client traces | System tables / the gateway / MLflow | T0 tested; the unified trace table's session, tool, error and loop rules tested on live traffic, the online review Job not run yet (`m13-trace-table-evals.md`); T2 tested with the opt-in MLflow tracing tier (`m5-client-tracing.md`) | T0 and the unified trace table's rules the same way; permission refusals not detected yet (none seen: eval trials bypass, gap 47) | T0 and the unified trace table wherever they're routed (not tested); Pi has no OpenTelemetry for client traces (gap 4) |
| Regression evals (Harbor, nightly canary) | `bundles/evals` | `cap-harbor-regression`, with the standard tier and the published config's MCP servers and skills in each trial | Paused: `cap-harbor-codex` runs without the kit tier (Harbor forces bypass mode, gap 47), and on default-image Sandboxes the platform's managed Codex config outranks the kit's (gap 64), so its trials measure the platform's setup; no nightly or after-change runs until trials can run with the kit's Codex config | None |

terminus-2 (Harbor's minimal harness) appears only in evals, as a neutral harness for comparing models apart from their harnesses
(`cap-harbor-terminus`, `m6-comparison.md`); it isn't a developer tool.

## What "not tested" means for the other harnesses
`ug` installs and launches them and points them at the gateway, so the server-side rows apply to whatever traffic they send through the
org services. The kit hasn't checked which settings each one honors, has no managed tier for them, and has no eval rows for them. Before
rolling one out, check its managed-settings support and add a tier the way `policies/claude/` and `policies/codex/` do; until then, treat
it as governed at the gateway only.
