# Evidence: client tracing, path (a) the MLflow Claude Code plugin under the standard tier (2026-11-02)

Question: the standard tier sets `allowManagedHooksOnly: true` and `strictKnownMarketplaces: []`. Can a force-enabled MLflow tracing
plugin still run its hook, and what has to be true on the machine? Path (b), the product path (`tracing.enabled` in the coding-agent
config), is not covered here; see "What is not shown".

Method: Claude Code 2.1.312 (the pinned version), in the `clients/` image with the dev routing drop-in and the standard tier, as
`cap-probe`, with `claude --debug-file` and a fresh log per session. The test scripts are local helpers
(`~/.cap-dev/clienttest/mlflow-plugin*.sh`; not kit code). The MLflow marketplace is `mlflow/mlflow`
(`.claude-plugin/marketplace.json`@f57ad27, name `mlflow-plugins`), the plugin is `mlflow-tracing` 0.2.0, sourced from the npm package
`@mlflow/claude-code` 0.4.0. It registers one `Stop` command hook, `node bundle/stop.cjs`.

## Results
| Case | Result |
|---|---|
| Standard tier only, `claude plugin marketplace add mlflow/mlflow` | Refused: `Marketplace source 'github:mlflow/mlflow' (github.com) is blocked by enterprise policy. No external marketplaces are allowed.` The existing acceptance check still holds |
| Add a drop-in with only `strictKnownMarketplaces: [{source: github, repo: mlflow/mlflow}]`, then `marketplace add` | Succeeds. The allowlist from a later drop-in is honored and joins the tier's `[]`, as the arrays-concatenate rule says. The container reaches GitHub |
| The full drop-in (allowlist, `extraKnownMarketplaces`, `enabledPlugins`, `env`) on a clean machine, headless | **The plugin is not loaded.** The debug log says `1 managed plugin(s) not materialized on this machine (… the marketplace is not registered here, its catalog is not loaded, or the plugin was never fetched)` and `Marketplace 'mlflow-plugins' is not in the allowed marketplace list`. A headless session does not fetch it. The admin step comes first (below) |
| Same, after `claude plugin marketplace add mlflow/mlflow` and `claude plugin install mlflow-tracing@mlflow-plugins` | **The `Stop` hook runs** (`Hooks: Stop [node …/bundle/stop.cjs] … finished with status 0`, about 170 ms). The plugin then reports `MLFLOW_EXPERIMENT_ID or MLFLOW_EXPERIMENT_NAME is not set`, which is its own configuration, so it reached its own code |
| Control: the same plugin enabled only in user settings, no managed `enabledPlugins` | `Skipping plugin hooks - allowManagedHooksOnly is enabled and no managed plugins`. The hook does not run, so the tier still blocks user-enabled plugins |
| User settings try to disable the managed plugin (`enabledPlugins: false`) | The hook still runs. A user cannot switch it off |

## What this means for the kit
- Path (a) is compatible with `allowManagedHooksOnly`, with three parts: an allowlist entry for `mlflow/mlflow`, the managed
  `extraKnownMarketplaces` and `enabledPlugins` entries, and a one-time per-user fetch (`claude plugin marketplace add mlflow/mlflow`
  then `claude plugin install mlflow-tracing@mlflow-plugins`). The fetch is an admin or bootstrap step, not something a headless
  session does by itself. Whether an interactive session fetches a managed plugin on its own was not tested.
- It fits as a separate optional drop-in (for example `65-cap-mlflow-tracing.json`), so it can be switched on or off independently of
  the tier and of path (b). The binary's own strings say a command-sourced plugin is disabled under `allowManagedHooksOnly`, but that
  applies to the `command` plugin source; this plugin's source is `npm` and was fetched normally.
- The plugin is configured through Claude settings `env` (`MLFLOW_CLAUDE_TRACING_ENABLED`, `MLFLOW_TRACKING_URI`,
  `MLFLOW_EXPERIMENT_ID` or `MLFLOW_EXPERIMENT_NAME` or `MLFLOW_TRACE_LOCATION`, `MLFLOW_WORKSPACE`).

## Trying to land a real trace (the kit's drop-ins, as `cap-probe`)
Setup: the two drop-ins from `policies/claude/tracing/` on top of the standard tier, the plugin fetched, `DATABRICKS_HOST` and a
`cap-probe` bearer in the hook's environment, `cap-probe` granted `MODIFY` on the four `cap_agents_*` tables and `CAN_EDIT` on the
experiment (Terraform and `bundles/core`, applied with the same code the PR carries). `SELECT` was added later, see the last row.

| Attempt | Result |
|---|---|
| Experiment by name (`MLFLOW_EXPERIMENT_NAME`), consumer-only `cap-probe` | The hook ran (status 0, 850 ms) and the plugin printed `Failed to initialize: HTTP 403 … This API is disabled for users without the workspace-access entitlement`. Looking an experiment up by name is a workspace API |
| Experiment by ID (`MLFLOW_EXPERIMENT_ID=3612389134924679`), consumer-only | Initialization passed. The export then failed: `Failed to export UC trace trace:/austin_choi_coding_agent_sandbox.cap_traces.cap_agents/<id>: HTTP 403 … workspace-access entitlement`. So the trace API needs the entitlement as well, and the ID does not avoid it |
| Experiment by name, `cap-probe` with `workspace-access` added for one session (run by the project owner with `tracing-landing-test.sh`; the entitlement was removed again) | The entitlement 403 is gone. The export then failed on the table privileges: `PERMISSION_DENIED … Failed to get signed principal context token for user {cap-probe} to write to austin_choi_coding_agent_sandbox.cap_traces.cap_agents_…` (the log line was cut at 520 characters, so the table name and the rest of the message are lost). With `MODIFY` and no `SELECT`, this is what the Zerobus reference predicts: it lists `MODIFY` and `SELECT` as the writer's table privileges |
| Same, after adding `SELECT` to `cap-probe` on the four tables (the only change from the row above) | **A trace landed.** The hook ran (status 0, 3.9 s) and printed no export error. Two spans reached `cap_traces.cap_agents_otel_spans` within a minute, `claude_code_conversation` and `llm`, and both carry the session's unique marker in their payloads. One row appeared in `cap_agents_otel_annotations`; `otel_logs` and `otel_metrics` stayed empty |

A first re-run of the script (with `SELECT`) used empty drop-ins, because it read them from a checkout that was on `main`; it proved nothing and was repeated after the script was changed to read the committed branch. The entitlement was removed again after every run (`reverted -> ["workspace-consume"]`).

- **What is stored.** Span attributes `mlflow.spanInputs` and `mlflow.spanOutputs` hold the prompt and the response in full (the marker
  was found in both spans). Other attributes are `mlflow.llm.model`, `mlflow.chat.tokenUsage` and `model`. Resource attributes are the
  host and process (`host.name`, `process.owner` = the OS user, `process.command_args`), with no Databricks identity. The trace metadata
  view adds `mlflow.trace.user`, `mlflow.trace.session`, `mlflow.trace.working_directory`, `mlflow.traceInputs`, `mlflow.traceOutputs` and
  `mlflow.claude_code_version`. `process.command_args` and the working directory can carry paths and arguments too.
- **Finding: `MODIFY` alone fails; a writer needs `SELECT` and `MODIFY`.** With only `MODIFY` the export was refused with
  `Failed to get signed principal context token … to write to …cap_agents_…`; adding `SELECT` was the only change before it worked.
- **Finding: a writer needs the `workspace-access` entitlement.** `cap-probe` has `workspace-consume` only, by design (it behaves like a
  gateway consumer). Ordinary developers have workspace access, so this is a prerequisite and not a blocker, but it means the
  `cap-probe` test cannot prove landing as it is.
- **How the entitlement was added.** Adding `workspace-access` to `cap-probe` for one session was blocked when the agent tried it (the
  auto-mode classifier treats it as a permission grant). The project owner ran `~/.cap-dev/tmp/tracing-landing-test.sh`, which adds it,
  runs one session and removes it again with a trap; the log shows `reverted -> ["workspace-consume"]`.
- **Name or ID.** The committed dev drop-in uses the experiment name, which survives the experiment being recreated (gap 33) but costs one
  lookup. The ID is shorter and stale after a recreate. Either needs the entitlement.

## What is not shown
- **The row filter.** Table-level `SELECT` lets a writer read every row. A filter limiting a writer to its own sessions has to key on a
  user: the spans table has none, only the trace metadata view has `mlflow.trace.user`, so a filter would need a join on `trace_id`.
  Untested at the time. A principal-scoped filter was tried afterwards (`m5-trace-row-filter.md`). A retention policy is not built either. `trace_writers` stays empty in the kit.
- **Credentials for the hook.** The hook is a Node process that authenticates through the MLflow SDK's unified Databricks auth
  (`DATABRICKS_HOST`/`DATABRICKS_TOKEN`, a CLI profile, `DATABRICKS_CLI_PATH`). It was tested with a bearer in its environment. How it works
  for a developer signed in with `ug login` is untested. The tier denies the model from reading Databricks credential files, which does
  not affect the hook process.
- **Where the traces appear in the UI.** One internal thread reported that plugin traces do not show in the Unity Catalog UI (medium
  confidence). The rows are in the tables; the UI was not checked.
- **Interactive fetch.** Whether an interactive session fetches a managed plugin by itself.
- **One session.** A single short session landed; long sessions, tool calls and failure behaviour (what the hook does when the export
  fails) were not exercised. The hook's 120 s timeout bounds it.
- Path (b), the product path, is untested: the workspace tracing config is `enabled: false`. The change was blocked by auto mode, and the
  project owner chose to leave it for a dogfood workspace.
