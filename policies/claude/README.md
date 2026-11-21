# policies/claude/

Claude Code managed-settings drop-ins. Claude Code reads `managed-settings.json` and then every `managed-settings.d/*.json` in name order;
later files win on scalars, objects merge per key, and arrays concatenate (Claude Code 2.1.312). The directory is `/etc/claude-code/` on
Linux and `/Library/Application Support/ClaudeCode/` on macOS.

The tier folders (`standard/`, `strict/`, `tracing/managed-settings.d/`) are files here, shared by every environment. An environment's own
files (marked rendered) aren't: Terraform renders them from `config/<env>/coding-agent-config.json` and `kit.yaml`
(`infra/terraform/workspace/modules/client-files`) and publishes them to the clients volume under the paths below, so a model, a label
or an MCP server is changed in the config, not in a drop-in.

| File | What it holds | Install on |
|---|---|---|
| `<env>/managed-settings.d/50-cap-gateway.json` (rendered, below) | Routing for one workspace: gateway URL, `apiKeyHelper`, org models. It blanks `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` because a user-set token outranks `apiKeyHelper`. | Developer machines without MDM. With MDM, `ug configure --global` writes the same keys to `managed-settings.json` from the published config (`docs/quickstart.md` step 8), so leave this file out |
| `<env>/managed-settings.d/55-cap-mcp.json` (rendered, below) | The MCP allowlist: the servers the coding-agent config delivers, plus `ug`'s `web_search`. The standard tier allows managed MCP servers only, so a server missing here is blocked. Add a server here when you add it to the config. | Developer machines, with or without MDM |
| `standard/managed-settings.d/60-cap-standard.json` | The standard tier. No bypass mode; deny `WebSearch` (the gateway rejects its hosted tool, and `ug` supplies a `web_search` MCP server) and reads or edits of Databricks credentials; managed hooks and MCP allowlist only; no marketplaces until the kit marketplace exists; no `--plugin-dir`/`--agents`/`--mcp-config`; no claude.ai connectors; no non-essential traffic or auto-update; no bundled skills (`disableBundledSkills`: Claude Code lists skills in 1% of the context, and its 18 bundled skills pushed an admin-rolled-out skill's description out, so the model never loaded it; `docs/evidence/m7-component-evals.md`). | Developer machines and eval sandboxes |
| `strict/managed-settings.d/70-cap-strict.json` | The strict tier, on top of standard: only managed permission rules apply (user-settings and `--allowedTools` rules are ignored, so headless use needs managed allow rules); Remote Control off; no session upload to claude.ai; no Artifact tool. | Opt-in, for fleets that need it |
| `tracing/managed-settings.d/65-cap-mlflow-tracing.json` and `tracing/<env>/managed-settings.d/66-cap-mlflow-tracing-<env>.json` (rendered, below) | Client tracing with the MLflow Claude Code plugin: admits the `mlflow/mlflow` marketplace, force-enables `mlflow-tracing@mlflow-plugins` so its `Stop` hook runs under `allowManagedHooksOnly`, and points it at the kit's trace tables (the second file holds the environment's experiment and `catalog.schema.prefix`). See "MLflow tracing" below. | Opt-in, on top of standard |

## MLflow tracing (optional)

The plugin has one `Stop` hook that sends a finished session to MLflow. Sessions land in the `cap-coding-agents` experiment's Unity Catalog trace tables (`<catalog>.cap_traces.cap_agents_*`), prompts and responses included.

What an admin has to do, beyond installing the two files:
- **Fetch the plugin once per machine.** A headless session does not fetch a managed plugin by itself (the log says "managed plugin(s) not materialized"). Run `claude plugin marketplace add mlflow/mlflow` and then `claude plugin install mlflow-tracing@mlflow-plugins` in the bootstrap. Whether an interactive session fetches it on its own was not tested.
- **Give the writer Databricks access.** The hook authenticates through the MLflow SDK's Databricks auth (`DATABRICKS_HOST` plus `DATABRICKS_TOKEN`, or a CLI profile). The writer needs the **workspace-access entitlement** (MLflow's trace API refuses consumer-only identities with a 403), `CAN_EDIT` on the experiment (`bundles/core`), and `SELECT` plus `MODIFY` on the four `cap_agents_*` tables (`terraform.trace_writers` in `config/<env>/kit.yaml`, empty by default). **Table-level `SELECT` lets a writer read every row, prompts and responses included.** The ingest path needs it: on `MODIFY` alone the export failed with "Failed to get signed principal context token", and the Zerobus reference lists both privileges.
- **Hide the rows from writers before adding real developers.** Every writer can read all rows unless the trace row filter is on (Terraform `trace_row_filter_function` and `trace_readers`, `infra/terraform/workspace/README.md`): then writers write but read nothing, not even their own sessions. The tables have no retention policy. The dev workspace has one writer, `cap-probe`, which only writes probe sessions.
- **Keep `MLFLOW_EXPERIMENT_NAME` in step with `kit_folder`** in `bundles/core` (the experiment's path).

Checked in `.github/workflows/policy-accept.yml` (the policy, not the export): the managed plugin's hook runs, a user setting that disables it does not stop it, and the same plugin enabled by the user alone is skipped. `docs/evidence/m5-client-tracing.md` has the details and what is not yet shown.

Eval trials get the `<env>` files as `evals/harbor/harbor_job.py` (`trial_settings`) derives them, plus the tier files; the Harbor
provider installs them per trial. The derived files are the developers' except for three settings: `apiKeyHelper` reads the
Sandbox's own token, because trials have no `ug` and no developer sign-in; `model`, the developers' default, is left out, because each
eval run chooses its model; and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is on even without a tier. Plus `57-trial-mcp.json`,
allowing the run's MCP servers, and `58-trial-model.json`, which sets env `ANTHROPIC_MODEL` to the run's model. The platform's own managed file on default-image Sandboxes sets env `ANTHROPIC_MODEL` to the published default, and
managed env outranks the model Harbor passes in. No other drop-in here may set `ANTHROPIC_MODEL` or `CLAUDE_CODE_SUBAGENT_MODEL` (a
test checks): a later file would override the run's model, or Harbor's subagent model. So trials get the developers' model allowlist (enforced), aliases and coding-agent-mode header, which also replaces the static
`User-Agent` the platform's own file sets on default-image Sandboxes. A copy of what each run installed is in its output folder
(`trial-settings/`).

The routing file doesn't set a `User-Agent`. `ug`'s MDM template sets a static `ucode/managed claude/managed`, which leaves
`agent_version` empty in `system.ai_gateway.usage`; Claude Code's own `User-Agent` carries its real version.

Claude Code's login pins (`forceLoginMethod`, `forceLoginOrgUUID`) can't be used with the gateway: with either one set, every session refuses
the `apiKeyHelper` key. So no managed setting stops a user from signing in to a personal claude.ai account, which is what `--teleport`,
`--cloud` and `ultrareview` need. Block Anthropic's sign-in endpoints at the network layer where that matters.

`.github/workflows/policy-accept.yml` tries to undo each setting as a user, in a fresh client container, on every PR that touches this
directory. Evidence: `docs/evidence/m2-claude-tiers.md`.
