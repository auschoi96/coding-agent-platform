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
| Regression evals (Harbor, nightly canary) | `bundles/evals` | `cap-harbor-regression`, with the developer drop-ins (key from the Sandbox's own token, model allowlist enforced) and the standard tier as published to the clients volume, and the published config's MCP servers and skills in each trial, run as `cap-trial` | Paused, and the eval Job refuses it: its route would carry `cap-eval`'s credential into the Sandbox, `cap-harbor-codex` runs without the kit tier (Harbor forces bypass mode, gap 47), and on default-image Sandboxes the platform's managed Codex config outranks the kit's (gap 64), so its trials would measure the platform's setup | None |

**Session metrics need a session id.** A harness that sends no session id is governed at the gateway (grants, limits, kill switch,
usage), but its session metrics (Fleet sessions, done share, cost per session) aren't available; the Fleet and Value pages say so per
harness (gap 87).

terminus-2 (Harbor's minimal harness) appears only in evals, as a neutral harness for comparing models apart from their harnesses
(`cap-harbor-terminus`, `m6-comparison.md`); it isn't a developer tool. **Currently paused and refused by `harbor_job.py`:** litellm
requires `OPENAI_API_KEY` (`cap-eval`'s token) in Harbor's process environment, where task `[environment|verifier] env` templates could
exfiltrate it into the Sandbox; tracked as a known limit in `docs/plan.md` until a non-env credential path exists.

The Command Center's in-app assistant (`cap-admin`) is an admin operations assistant routed through a separate admin-only service
(`cap_gateway.cap_assistant`, approvers only) and is never added to developers' `coding-agent-config.json` or harness tiers.

**How a Claude Code trial differs from a developer machine.** The model sees the same settings, models and MCP tool names. Three
things differ, by design:
- **Auth:** the key is the Sandbox's own token (`cap-trial`'s), read by `apiKeyHelper`, not `ug auth-token`.
- **MCP transport:** trials reach the gateway's MCP services over HTTP, through Claude Code's managed MCP config with a
  `headersHelper` that reads the same token; developers go through `ug`'s stdio proxy. Latency and error shapes can differ.
- **The model:** each eval run sets it in a managed drop-in. The platform's own managed file on default-image Sandboxes sets the published
  default, which would otherwise win.
- **Project MCP servers:** the managed MCP config has exclusive control, so a repository's own `.mcp.json` servers don't load in a
  trial, while a developer gets them, subject to the allowlist. No kit task declares any.

Trial MCP calls see `cap-trial`'s data, not a developer's: a server such as Genie One answers from far less.

**`availableModels` with `enforceAvailableModels`** (Claude Code 2.1.312, observed 2026-11-20; gap 77): an unlisted model isn't refused.
Claude Code silently uses its built-in default instead, through the opus alias (the service your opus alias points at, in its
1M-context mode). That held in a trial and on a developer client, given as `--model` or as `ANTHROPIC_MODEL`, even with the developer
drop-in's `model` set. So an unlisted model never runs as the session's model, but the fallback is the costliest service, and nothing
reports it. Whether subagents are held to the list is untested (V-7 live half: unproven (needs a token-spending trial; Austin's call)).

**Subagents in a trial** run the trial's model: Harbor sets `CLAUDE_CODE_SUBAGENT_MODEL` to it. A developer's subagents follow Claude
Code's own choice and the developer alias mapping.

## What "not tested" means for the other harnesses
`ug` installs and launches them and points them at the gateway, so the server-side rows apply to whatever traffic they send through the
org services. The kit hasn't checked which settings each one honors, has no managed tier for them, and has no eval rows for them. Before
rolling one out, check its managed-settings support and add a tier the way `policies/claude/` and `policies/codex/` do; until then, treat
it as governed at the gateway only.
