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
  - `model`, the developers' default, is left out (since the follow-up to #148, below): the Job chooses each run's model.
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

## Acceptance (2026-11-20)
1. **Grant:** the secret's owner granted `cap-eval` `USE_SCHEMA` and `READ_SECRET` before the merge. It's permanent.
2. **The automatic run** (`cap-evals-on-change` run 366351286066440, on #148's new manifest; harbor task 3,195 s from start to end,
   Harbor's own exit at 2,925 s). Checks, read-only:

   | Check | Result |
   |---|---|
   | Trials recorded | 50 of 50: 31 passed, 1 invalid |
   | Claude Code version | `2.1.312` on every trial, the pin |
   | MCP, from each trial's stream-json `init` line | 50 of 50 show `system-ai-genie_one_mcp` as `connected`, so `headersHelper` works on 2.1.312 |
   | Gateway rows, on the run's session IDs (`cap_obs.gateway_requests`) | one requester, `cap-trial` (`579e6b2f…`): 212 requests over 47 sessions while rows were arriving |
   | Gateway rows by identity, 11:42:11 to 12:35:26 UTC | `cap-eval` 0. `cap-trial`: 231 model requests and 200 MCP requests, so MCP authenticated as `cap-trial` too |
   | Credentials in the run's files | none: the scrub replaced 0 of 755 files |
   | Agent env in `config.json` | empty; the environment kwargs are `claude_settings_dirs`, `image_schema` and `mcp_servers` |
   | Gate | `no_detectable_change`: pass@1 66.7% against a 71.2% baseline (95% interval -17.2% to +7.3%, MDE 17.3%). No setup-driven move to accept |
3. **Targeted runs**, one attempt each, with `acceptance:*` variants so they stay out of the as-shipped slots:

   | Run | Parameters | Result |
   |---|---|---|
   | 304731676830345 | oracle, `smoke.yaml` | 1 of 1 reward 1: a default-image Sandbox created as `cap-trial` works end to end |
   | 1001571220110849 | `mcp-sql` component suite, `mcp_servers=system.ai.dbsql` | 2 of 2 passed; both trials show `system-ai-dbsql` and `system-ai-genie_one_mcp` as `connected`. The SQL path works as `cap-trial`: SQL access, the warehouse auto-select, the fixture view |
   | 322760109505661 | `model=coding_codex`, outside the allowlist | passed, but the `init` line's model was `coding_default` |
   | 852105923201022 | `model=coding_fast`, allowed (the control) | passed, but the `init` line's model was `coding_default` |

   **Finding: the model parameter was ignored.** The two rows above record `coding_codex` and `coding_fast` in `harbor_trials.model`
   but ran `coding_default`. Their `acceptance:*` variants keep them out of every gate slot. #149 blamed the developers' managed
   `model` and left it out of the trial drop-ins. That was wrong, and "The cause" below has the real one. #149's model check is what
   caught the reruns.

   **The cause** (bisected 2026-11-20). On default-image Sandboxes the platform's own `/etc/claude-code/managed-settings.json` now
   mirrors the published config: `availableModels`, `enforceAvailableModels`, `modelPicker`, and env `ANTHROPIC_MODEL` = the config's
   default, `coding_default`. That reverses S3-D4's "not set: ... availableModels" from 2026-11-19, so the change landed after spike S4.
   Managed env is assigned onto the process environment last (`m2-claude-tiers.md`), so it outranks the `ANTHROPIC_MODEL` Harbor sets.

   | Run | Where | Result |
   |---|---|---|
   | 1053225862227666, 138947019484073 | default image, as `cap-trial` | no `claude` on the PATH before Harbor's install, even after the platform's files appear; after Harbor's bootstrap install, `claude --version` = 2.1.312. No wrapper is involved |
   | local client container (2.1.312, as `cap-probe`) | managed files replaced | `ANTHROPIC_MODEL=coding_fast` ran `coding_fast` under every kit setting: the allowlist and its enforcement, the picker, the developer aliases, the full standard tier, Harbor's env and flags, a fresh `CLAUDE_CONFIG_DIR`. A managed `model: coding_default` doesn't outrank it either |
   | 715178457321723 | default image, Harbor's install and the trial drop-ins | the platform file has env `ANTHROPIC_MODEL` = `coding_default`; Harbor's launch with `ANTHROPIC_MODEL=coding_fast` ran `coding_default` |
   | 543131190945329 | the same, plus the fix's `58-trial-model.json` | **F1:** `coding_fast` ran, and the reply succeeded. **F2:** with the file set to `coding_codex`, which is off the allowlist, Claude Code ran `coding_opus[1m]` and succeeded: it wasn't refused |

   **The fix.** `write_trial_settings` writes `58-trial-model.json`, with env `ANTHROPIC_MODEL` set to the run's model. Drop-ins load
   after the platform's base file and merge env per key, so it wins and leaves the other keys alone. Subagents keep Harbor's own
   `CLAUDE_CODE_SUBAGENT_MODEL` (process env, the run's model). A test keeps every kit drop-in from setting `ANTHROPIC_MODEL` or
   `CLAUDE_CODE_SUBAGENT_MODEL`. The model check compares exactly: a suffix such as `[1m]` marks Claude Code's own default, its
   fallback, so it counts as another model.

   **The allowlist, as observed** (gap 77). `enforceAvailableModels` doesn't refuse an unlisted model. Claude Code silently uses its
   built-in default instead, through the opus alias, here `coding_opus[1m]`:
   - in a trial (F2), given as managed env `ANTHROPIC_MODEL`;
   - on a developer client (the client container as `cap-probe`, 2.1.312, the real developer drop-in, which sets `model:
     coding_default`), given as `--model` and as `ANTHROPIC_MODEL`. A listed `--model coding_fast` ran as asked.

   So an unlisted model never runs as the session's model (subagents: untested, 3-3), but the fallback is the costliest service, and
   nothing reports it. This supersedes the earlier
   client note (`m1-client-e2e.md`) that an unlisted `--model` got past the allowlist; that predates `enforceAvailableModels`. In a
   trial, the model check fails such a run before anything is recorded.

   **An unannounced platform change.** The platform's managed file had no model settings on 2026-11-19 (spike S4, S3-D4). On
   2026-11-20 it carried the published config's `availableModels`, `enforceAvailableModels`, `modelPicker` and env `ANTHROPIC_MODEL`.
   Any env the platform sets outranks what Harbor sets, so PR-O's fingerprints add the platform file's key and env names per run.

   **Scope.** `harbor_trials` rows for Claude Code since 2026-11-19: `coding_default` in 3 as-shipped runs (154 trials) and 1
   `mcp:system.ai.dbsql` run (2), plus the two mislabeled acceptance rows. The reruns wrote none. Every run between the platform change
   and today asked for `coding_default` anyway. Custom-image trials have no platform file, so they always ran the Job's model.
   The gates of those two runs record their `primary_model` (a destination model) apart from the slot's `model`, a second record of
   what ran.

   *Pending, the acceptance of the fix (`58-trial-model.json`)*, written before its reruns (`acceptance:allowed-model-3`,
   `acceptance:disallowed-model-3`):
   - **3b-3, `model=coding_fast`:** the `init` model is exactly `...coding_fast`, the rows record `coding_fast`, and the gateway rows are
     `coding_fast`. A `coding_default` or `coding_opus` row would be an alias side call: note it;
   - **3-3, `model=coding_codex`:** the model check fails the run, no rows are written, and the `init` model is anything but
     `coding_codex`. Check the subagents specifically: Harbor's `CLAUDE_CODE_SUBAGENT_MODEL` is `coding_codex` there, so a
     `coding_codex` gateway row would mean the allowlist doesn't cover subagents, which belongs under gap 77. The trial runs to the end
     on the fallback (one Opus smoke trial) before the check fails it;
   - **3c, `model=coding_opus`** (new): what the `init` line reports for a deliberate Opus run. If it's `...coding_opus[1m]`, the exact
     check turns every correct Opus run red, and the comparison then has to tell "asked for X, ran X with a context suffix" apart from
     "asked for Y, fell back to X" before Opus runs can be recorded;
   - **the first as-shipped run after the merge:** `58` sets `coding_default`, the `init` model matches exactly, rows are written as
     usual, and the verdict doesn't move. The policy digest changes, but the slot doesn't include it.

   *Results (2026-11-20, after #151 deployed; job 564048586997144, `suites/smoke.yaml`, 1 attempt; gateway rows read at 16:25Z, about
   30 minutes after the trials, and unchanged over a second read):*

   | Run | Asked for | `init` model | Rows | Gateway rows (cap-trial) | Gate |
   |---|---|---|---|---|---|
   | 3b-3, 373701812647671 | `coding_fast` | `...coding_fast` | 1, `coding_fast`, reward 1 | 3 to `coding_fast` (`claude-haiku-5-5`), no others | `no_baseline`, `primary_model` `claude-haiku-5-5` |
   | 3-3, 701714922539927 | `coding_codex` | `...coding_opus[1m]` | none: the model check failed the harbor task | 4 to `coding_opus`, none to `coding_codex` | skipped (upstream failed) |
   | 3c, 601853119004813 (`acceptance:opus-name-3`) | `coding_opus` | `...coding_opus` | 1, `coding_opus`, reward 1 | 4 to `coding_opus` (`claude-opus-5-5`) | `no_baseline`, `primary_model` `claude-opus-5-5` |

   - **3b-3 passes:** the Job's model runs, with no alias side calls.
   - **3-3 passes:** the unlisted model fell back to the opus alias, the check refused the run, and nothing was recorded. Its
     `mlflow_run` failed on "No rows for job-701714922539927", as it should without rows.
   - **The subagent question stays open:** no gateway row of any run carries a `client_subagent_id`, so no subagent ran. Whether
     Harbor's `CLAUDE_CODE_SUBAGENT_MODEL` is held to the allowlist needs a task that delegates (gap 77).
   - **3c answers the open question:** a deliberate Opus run reports plain `...coding_opus`. `[1m]` appears only on the fallback path,
     so the exact check doesn't turn correct Opus runs red.
   - **The first as-shipped run after the merge** was PR-H2's change run (on-change 746421363888687, eval run 458371583714171, still
     on the Harbor pin): every Job task succeeded (49 of 50 trials valid), the exact model check passed and rows were written, and the gate read
     `no_detectable_change` (pass@1 +0.5%, 95% interval -10.1% to +11.0%). The verdict didn't move, so G2d is accepted.

   *Earlier criteria* (for #149's reruns 3b-2 and 3-2, both refused by the model check), with new variants (`acceptance:allowed-model-2`,
   `acceptance:disallowed-model-2`), so the mislabeled runs don't become their baseline:
   - **3b, `model=coding_fast`:** the `init` line's model is `coding_fast`, and the run's gateway rows name only `coding_fast` (a
     `coding_default` row would be an alias side call). This rerun is what tells the outcomes apart.
   - **3, `model=coding_codex`:** read it only after 3b shows `coding_fast`, which proves the Job's model is honored. The gateway's
     rows decide the outcome; the `init` line only says which path was taken. "Nothing names `coding_codex`" isn't enough on its
     own, because the bug produced exactly that. The possible outcomes:
     - **refused:** Claude Code's own allowlist message, not an API error, and no gateway request from the trial. A pass. An `init` line
       naming `coding_codex` followed by a local refusal also passes;
     - **fell back:** the `init` line shows `coding_default`, and the gateway rows are `coding_default` only. The allowlist held, since
       the disallowed model never ran, and the model check turns the harbor task red by design. A pass on both counts;
     - **not enforced:** any `coding_codex` gateway row, a subagent's included (Harbor sets `CLAUDE_CODE_SUBAGENT_MODEL` to the Job's
       model, and no drop-in sets it), or a gateway 4xx for `coding_codex` in the log. A fail, and a gap entry.

     When the check fires, the run's other tasks behave as follows:
     - `harbor` fails;
     - `mlflow_run` fails ("No rows for ...");
     - the gate is skipped;
     - `integrity` and `quality` still append correctly labeled rows for that unrecorded run, and `review` queues its suspicious trials.
   - **The model check** (`cap_harbor/results.py` `model_mismatches`) compares each Claude Code trial's `init` model with the model its
     row would record, which is Harbor's `model_info.name`, the Job's model. On run 852105923201022 it reports the mislabeled trial:
     "asked ...coding_fast, ran ...coding_default". The harbor task raises before the results write. The `cap-record-trials`
     backfill prints `skipped: model mismatch` and goes on to the next run. So neither writer records a trial that ran another model,
     the two earlier mislabeled runs included. A trial refused before its `init` line passes, since nothing ran.

     The check is a guard, not proof. `claude-code.txt` is written inside the Sandbox, so an agent could rewrite it. That would be a
     loud denial (a red run and a failure email), never a wrong row. The gateway's rows by service decide "requested = used", and
     PR-H's model-used column should come from them. Until then, every targeted run states it from those rows.

   The developer aliases (`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`) stay as developers have them, so a trial's subagent and
   background calls follow the developer mapping. In run 366351286066440 every trial had one destination model
   (`claude-sonnet-5-5`, 50 of 50), so none was set aside as a fallback. The `coding_fast` rerun checks the same thing for a
   non-default model: a trial with two destinations because of an alias would be wrongly set aside as a fallback.
   Watch `gate/fallback_trials`: with the Job's model at `coding_default`, a haiku-tier side call lands on `coding_fast` and removes
   that trial from the gate's count.
   **The MCP names** a developer client registers (`claude mcp list` in the installer test, #148's CI) include `system-ai-genie_one_mcp`,
   the same name the trials use.
4. **The next dev canary** (07:00 UTC): its late trials still authenticate. *Pending.*

**The 07:00 canary on 2026-11-20** (run 1067333265521288) ran G2a's code before #148 deployed:
- its `harbor` task succeeded ("recorded 50 of 50");
- `integrity` and `mlflow_run` both started at 08:08:18 and timed out at about 915 s. Integrity hung after its scan, at its first table query, and `mlflow_run` before its first print;
- the same tasks took 87 s and 84 s in the run above.

It looks like a transient serverless Spark stall, not G2a (the verifier agrees: neither file changed, and integrity doesn't use
`fresh`). That night has no integrity or gate row.

Not yet exercised: rotating `cap-trial`'s secret in place with `secrets-uc update-secret ... value` (`docs/quickstart.md` section 9).
The SDK's `update_secret` documents `value` as updatable, and the CLI accepts the arguments. It runs at the next rotation, before
2026-12-15.
