# M16 PR-G2b: trials run as `cap-trial`, and no token goes into a trial (2026-11-20)

M16 PR-G (`docs/plan.md`). Every Databricks Sandbox runs with its creator's credential and mounts (gap 76). PR-F and PR-G1 (#144 to #146)
created `cap-trial` and gave it what a trial needs. This PR makes the eval Job create every trial's Sandbox as `cap-trial`, and takes
`cap-eval`'s token out of the trial. Before it, the token reached a trial in two ways:
- the Claude Code key (`ANTHROPIC_AUTH_TOKEN`);
- every MCP header: Harbor resolves `${VAR}`s in the orchestrator and passes the values into the Sandbox's env as `MCP_AUTH_*`
  (Harbor `c23909f`, `agents/mcp_headers.py`, `agents/installed/claude_code.py:1902-1935`).

## How it works
- **Identity (`harbor_job.py`):**
  - The Job, as `cap-eval`, reads `cap-trial`'s OAuth secret (bundle variable `trial_secret`).
  - It checks that the secret signs in as `trial_application_id` (`/Me`) before any trial runs.
  - It passes the secret to the Harbor subprocess as env only (`CAP_TRIAL_CLIENT_ID`, `CAP_TRIAL_CLIENT_SECRET`), never as an
    environment kwarg, which Harbor saves in its run files.
  - The provider (`cap_harbor/databricks_sandbox.py`, `trial_client`) builds its client from them with an explicit `oauth-m2m` auth
    type.
  - The subprocess no longer gets `DATABRICKS_TOKEN`. terminus-2's model calls keep `cap-eval`'s token: they run in the Job's own process,
    not in a Sandbox.
- **The model key:** Claude Code trials get the environment's developer drop-ins (`--developer-settings
  policies/claude/<env>/managed-settings.d`), transformed by `trial_settings`. That's Austin's decision of 2026-11-19, "Kit eval drop-in":
  - `apiKeyHelper` becomes `SANDBOX_TOKEN_COMMAND`, a read of the token in `/run/lakebox/databrickscfg`. That's the Sandbox's own 1-hour
    token, which the platform rewrites about every 30 minutes; spike S4 kept a session authenticated for 80 minutes with it.
  - `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is added. The standard tier sets it, but the `no-policy-tier` control had been running
    without it.
  - Everything else passes through: the model allowlist and its enforcement, the aliases, the picker, the coding-agent-mode header. A new
    developer setting then reaches trials by default.

  The transformed files are kept with the run's output (`trial-settings/`) and in its policy digest. Harbor's env carries no key, so Harbor
  passes none in (`claude_code.py:285-296`), and the drop-ins blank `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`, as on developer
  machines. The former `policies/claude/eval` drop-in held only the coding-agent-mode header, which the developer drop-in already sets, so
  it's gone.
- **MCP:** the provider writes `/etc/claude-code/managed-mcp.json` with one HTTP entry per gateway MCP service. Each entry has a
  `headersHelper` that prints `{"Authorization": "Bearer <the Sandbox's token>"}`. Claude Code runs the helper on each connection and
  again after a 401, and managed MCP servers skip the standard tier's allowlist (`allowManagedMcpServersOnly`). The source is the Claude
  Code docs, as read by the docs agent on 2026-11-19: `mcp.md` and `managed-mcp.md`. `managed-mcp.json` has exclusive control, so Harbor's
  `--mcp-config` isn't passed for Claude Code, and `results.py` records the servers from the provider's kwarg. Every kit task declares
  `mcp_servers = []`, so exclusive control blocks nothing.
  Trials also inherit the developer MCP allowlist (`55-cap-mcp.json`), which names only the published servers, and the docs don't
  settle whether allowlists filter managed MCP servers. So `write_trial_settings` adds `57-trial-mcp.json`, allowing each of the
  trial's servers, a component suite's candidate included. Allowlists concatenate across drop-ins.
- **Codex:** refused (`harbor_job.py` exits 2) while Codex is paused, because its route would carry `cap-eval`'s token into the Sandbox:
  `OPENAI_API_KEY`, the platform provider's `DATABRICKS_BEARER`, and MCP headers. Its route and `evals/harbor/codex/config.toml` are
  deleted, rather than kept unreachable. M16 Phase 6 restores them from git history, with the Sandbox's own credential in place of every
  `cap-eval` token.
- **Scrub:** every output file is scrubbed of both `cap-eval`'s token and `cap-trial`'s secret.
- **Change manifest:** `clients.tf` now lists the environment's developer drop-ins as trial inputs, in place of the eval folder. A change to
  them starts an after-change eval run.

## How trials differ from developer machines
These differences are by design, and `docs/harness-tiers.md` records them too:
- **Auth:** `cap-trial`'s Sandbox token, not `ug auth-token`.
- **MCP transport:** HTTP with a helper, where developers have `ug`'s stdio proxy. The server and tool names are the same (`mcp_name`).
- **Project `.mcp.json` servers** don't load in a trial.
- **MCP calls see `cap-trial`'s data:** Genie One and the SQL MCP server answer from `cap-trial`'s grants, not a developer's.

## Checks
- `python -m pytest evals/harbor/tests`: 151 passed. That's 13 new tests in `test_trial_identity.py`, covering:
  - the derived drop-ins, built against the real `policies/claude/dev` files;
  - the token command and the `headersHelper`, run in `sh` and `bash` against a stand-in credential file;
  - the MCP list;
  - the scrub of several credentials;
  - the MCP servers recorded from the provider's kwarg;
  - `harbor_job` refusing Codex, and Claude Code without `--developer-settings`, before it touches the workspace.
- Ruff: clean.

## Acceptance (after the merge)
*Pending.* The order matters:
1. **Before the merge:** the secret's owner grants `cap-eval` `USE_SCHEMA` and `READ_SECRET` again (`grant-cap-eval-trial-secret.sh`).
   The grant is permanent from here on, because every eval run reads the secret.
2. **The automatic run.** The merge's apply writes a new change manifest, so `cap-evals-on-change` starts a Claude Code run, the first as
   `cap-trial`. From it:
   - every trial's stream-json `init` line (`agent/claude-code.txt`) lists each MCP server, Genie One included, as `connected`. That
     proves `headersHelper` on 2.1.312, which so far is only seen as a string in a later binary;
   - the run's gateway usage rows (`system.ai_gateway.usage`, requester only) show `cap-trial`'s application ID, not `cap-eval`'s;
   - the session log's `version` equals the pin (`2.1.312`);
   - `~/.cap-dev/tmp/scrub-harbor-runs.py` finds no token in the run's files.

   Its verdict can move because the trial setup changed, not because anything regressed:
   - custom-image trials now get the developer env and an enforced model allowlist;
   - MCP connects differently.

   Read its reasons first. If it's flagged as a regression and the reasons come from the setup, mark the run accepted (MLflow tag
   `gate.accepted`; the gate reads it only on flagged runs) so it starts the new baseline.
3. **Targeted runs,** one attempt each:
   - the oracle on `smoke.yaml`, which must score 1;
   - the SQL MCP component suite (`suite=../kit-tests/suites/components/mcp-sql.yaml`, `mcp_servers=system.ai.dbsql`,
     `variant=mcp:system.ai.dbsql`). It proves the SQL path as `cap-trial` end to end: SQL access, the warehouse auto-select, the
     fixture view;
   - a model outside the developer allowlist (`coding_codex`, a GPT service). It must be refused in a trial, while the automatic run's
     allowed model passes;
   - the trial's MCP server names compared with `claude mcp list` in the client container as `cap-probe`.
4. **The next dev canary** (07:00 UTC, about 35 to 85 minutes): its late trials still authenticate.

Not yet exercised: rotating `cap-trial`'s secret in place with `secrets-uc update-secret ... value` (`docs/quickstart.md` section 9). The
SDK's `update_secret` documents `value` as updatable, and the CLI accepts the arguments. It runs at the next rotation, before 2026-12-15.
