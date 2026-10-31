# Evidence: M1 step 6, the Harbor regression eval as a bundle (2026-10-31)

Workspace `coding-agent-platform-sandbox` (ws `7474652013941669`), catalog `austin_choi_coding_agent_sandbox`. This builds on the
spike in `m1-harbor-on-databricks.md` (same Harbor pin `c23909f`, `databricks-sdk==0.158.0`, Claude Code 2.1.312).

## Decisions (Austin, 2026-10-31)
- **Run-as:** test whether an SP can run sandboxes first; if it can, the Job runs as a dedicated SP. It can (below), so the Job runs as `cap-eval`.
- **Suite:** the proven tasks plus one kit-authored task.
- **Image refresh CI:** build it in step 6, as manual dispatch only.
- **Warehouse:** a kit-owned serverless warehouse rather than a grant on the Starter Warehouse.

## Service principals and sandboxes
- **An SP can run a sandbox.** As `cap-ci` (one approved call, 22:23 UTC): `create_sandbox` → RUNNING within about 1 s → `execute_command_sync` ran as `sandbox-agent` (uid 10086) → `delete_sandbox`. The default image has `claude`, `codex`, `ug`, `databricks`, `mlflow`, `uv` and `gh` in `/usr/local/bin`.
- **Sandboxes apply the kit's published coding-agent config.** `/etc/claude-code/managed-settings.json` doesn't exist at RUNNING. The platform writes it a few seconds later; a developer-created sandbox had it after a 45 s wait. Its contents:
  - `apiKeyHelper` `ug auth-token --host … --profile DEFAULT --use-pat`;
  - `availableModels` = `cap_gateway.coding_default` / `coding_fast` with `enforceAvailableModels: true`;
  - `env.ANTHROPIC_BASE_URL` = the gateway;
  - a static `User-Agent: ucode/0.1.0+77638b6 claude/2.1.309`.

  So the spike's `system.ai.claude-haiku-5-5` is no longer an allowed model; the eval uses `cap_gateway.coding_default`. The kit's Claude Code drop-in (`policies/claude/…`) isn't applied in sandboxes.

## Identity and grants (Terraform, PRs #9–#11, all applied by CI and followed by an empty plan as `cap-ci`)
- **PR #9:** SP `cap-eval` (`552bb474-ac77-4cce-a5bb-8b9055ccc016`, workspace access) and 14 grants: gateway `USE_SCHEMA` + `EXECUTE` on both services; `USE_SCHEMA`, `READ_VOLUME` on `cap_images`; `READ_VOLUME`, `WRITE_VOLUME` on `cap_evals.harbor_runs`; trace-table grants.
- **PR #10:** the trace-table grants moved to the new experiment's tables: `SELECT`/`MODIFY` on `cap_traces.cap_evals_otel_{spans,logs,metrics,annotations}`, `SELECT` on `cap_evals_trace_{unified,metadata}`. The developer `cap_agents_*` tables aren't granted.
- **PR #11:** `cap-eval`'s rule set. Creating the Job failed with `Cannot bind the service principal provided in 'run_as' field (cap-eval) to the job. The user creating or updating the job must have 'servicePrincipal.user' role on the service principal. (403 PERMISSION_DENIED)`. The rule set held only `cap-ci` as manager (it created the SP), and workspace admin isn't enough. It now keeps `cap-ci` as manager and gives `servicePrincipal.user` to `cap-ci` and `var.eval_job_deployers` (dev: the developer).

## Bundles
- **`bundles/core`:**
  - adds experiment `cap-evals` (`3375892879047065`), trace location `cap_traces` prefix `cap_evals`, `CAN_EDIT` for `cap-eval`;
  - adds the serverless 2X-Small warehouse `cap-evals` (`7e5a4cc646905c1b`, auto-stop 5 min), `CAN_USE` for `cap-eval`;
  - the next plan shows 0 changes.
- **`bundles/evals`:**
  - schema `cap_evals` and volume `harbor_runs` from the spike (bound; only their comments changed);
  - Job `cap-harbor-regression` (`245528746290177`), `run_as` `cap-eval`, `max_concurrent_runs: 1`;
  - job parameters `suite`, `agent`, `model`, `attempts`, `n_concurrent`;
  - code from `evals/harbor` through `sync.paths`;
  - the next plan shows 0 changes.
- **Job tasks:**
  1. `harbor`: `harbor_job.py --suite suites/regression.yaml`, environment pins Harbor `c23909f`, `databricks-sdk==0.158.0`, `dockerfile-parse`.
  2. `rewards` (`run_if: ALL_DONE`): `log_rewards.py`, environment `mlflow==3.17.2`.

### Findings
- **The spike experiment can't be adopted (gap 33).** After `bundle deployment bind`, the plan was **recreate** (a delete), reason `trace_location.uc_trace_location.table_prefix` "spec:immutable". The experiment was created through the MLflow client, so its remote trace location carries only `effective_table_prefix`. Leaving `trace_location` out of the definition also forced a recreate. So the kit creates its own experiment, as an adopter's deploy would. `cap-harbor-evals` (`3595307288886420`) was unbound and left as history.
- **A `run_as` SP can't read the deployed code by default (gap 34).** The first run failed in both tasks with `Cannot read the python file /Workspace/Users/…/.bundle/cap-evals/dev/files/evals/harbor/harbor_job.py. Either it does not exist, or the identity used to run this job, 552bb474-…, lacks the required permissions`. Despite `max_retries: 0`, the platform retried each task once.
  - The fix is a bundle-level `CAN_VIEW` for `cap-eval`, which gives it `CAN_READ` on the bundle folder (checked with `permissions get directories`).
  - A bundle-level grant collides with a resource-level grant to the same SP. The CLI keeps the resource-level grant but warns, which fails `validate --strict` (`bundle/config/mutator/resourcemutator/apply_bundle_permissions.go@v1.23.0`, `convertPermissions`).
  - So the experiment and warehouse, which need more than view, live in `bundles/core`. The warehouse moved there by unbind/bind, keeping its ID.
- **MLflow needs a SQL warehouse to touch UC-stored traces.** `get_trace` failed with `sql_warehouse_id is required`, and `log_feedback` with `SQL warehouse ID is required for accessing traces in UC tables` (MLflow 3.17.2, `MLFLOW_TRACING_SQL_WAREHOUSE_ID`). Locally, MLflow's warehouse helper also ignores the tracking URI's profile, so set `DATABRICKS_CONFIG_PROFILE`.
- **Trial → trace mapping:**
  - Harbor keeps each trial's Claude Code session as `agent/sessions/projects/<cwd>/<session-id>.jsonl`.
  - The trace's root span (`claude_code.interaction`) carries `session.id`, and its resource carries the Job's `harbor.run`. MLflow also exposes the session as trace metadata `mlflow.trace.session`.
  - The trace ID is `trace:/<catalog>.cap_traces.<prefix>/<otel trace id>`.
  - Checked on spike run `job-1793405249`: the fix-git session `294f90d0…` maps to trace `33b9282f…`.

## Suite and kit task
- **`evals/harbor/suites/regression.yaml`** is a Harbor job config (`-c`) with only the task sources: Terminal-Bench 2 `fix-git` and `large-scale-text-editing` (custom images), `hello-world/hello-world`, and the kit task. The Job sets the agent, model and environment. Harbor resolves config paths against the working directory, so the Job runs Harbor from `evals/harbor`.
- **`evals/harbor/tasks/cap-fix-median`:** `median()` sorts in place and ignores even lengths. The hidden tests check odd and even lengths, floats, a single value, an unchanged input, and `ValueError` on empty input.
  - Single-stage `ubuntu:24.04` with `python3`, so it runs by replay.
  - Local check: the shipped code fails (2 failures, 1 error) and the reference solution passes.
  - `python3 -m unittest <absolute path>` can't import a file outside the working directory, so `test.sh` runs the test file directly.

## Image refresh workflow (`.github/workflows/sandbox-images.yml`)
- **Triggers and inputs:** manual dispatch only. Inputs are `images` (task `docker_image` references) and `push` (default false: build only).
- **Naming:** each image is built from `evals/harbor/sandbox-image` with `BASE=<image>` and tagged `<registry>/<catalog>.cap_images.<owner>-<name>:<tag>-sandbox`. That's the provider's `_image_uri` mapping; the bash and Python mappings agree on the two suite images, and bad references are rejected.
- **Push:** with `push=true`, it mints a `cap-image-publisher` token (secret on stdin, token masked) and logs in with `-u oauthtoken` under a temporary `DOCKER_CONFIG`.
- **On the laptop runner:** Docker Hub is blocked inside Colima, so it can only build from task images already loaded there (`alexgshaw/*:20251031` are). Runners with normal egress pull as usual.
- **Build-only dispatch** (run `41252895711`, `images=alexgshaw/fix-git:20251031`, `push=false`): it built and tagged `7474652013941669.container.us-east-2.cloud.databricks.com/austin_choi_coding_agent_sandbox.cap_images.alexgshaw-fix-git:20251031-sandbox` from the Colima copy, and the push step was skipped. No registry version was created. A `push=true` dispatch needs the repo secret and Austin's OK.

## Runs (Job `245528746290177`, as `cap-eval`)
| Run | Agent | Result |
|---|---|---|
| `519352400303998` | oracle | Both tasks INTERNAL_ERROR: `cap-eval` couldn't read the bundle files (gap 34). No sandbox was created. |
| `243629794862730` | oracle | **SUCCESS.** 4/4 trials, reward 1.0, 0 errors, Harbor 189 s. It covers: <ul><li>`fix-git` and `large-scale-text-editing` from `cap_images` custom images, so the SP's `READ_VOLUME` works;</li><li>`hello-world` and the kit's `cap-fix-median` by replay;</li><li>the `rewards` task (4 trials, 0 sessions, logged 0, as expected for oracle).</li></ul> Output: `/Volumes/…/cap_evals/harbor_runs/job-243629794862730`. |
| `414952700495004` | claude-code, `cap_gateway.coding_default`, 1 attempt, 4 concurrent | `harbor` **SUCCESS**: 3/4 reward 1.0 (`hello-world`, `cap-fix-median`, `fix-git`); `large-scale-text-editing` 0.0. 0 errors, Harbor 318 s; 391,836 input tokens (299,316 cached), 3,534 output. `rewards` failed: `PermissionDenied: This API is disabled for users without the databricks-sql-access entitlement`. MLflow's `get_trace` on UC traces calls `ensure_sql_warehouse_running` → `WarehousesAPI.get`. The platform retried it once despite `max_retries: 0`. |
| same run, repaired (`rerun_tasks: [rewards]`, after PR #12 gave `cap-eval` `databricks_sql_access`) | — | `rewards` **SUCCESS**: 4 trials, 4 sessions, one trace each, `logged 4 feedback values`; MLflow started the stopped `cap-evals` warehouse. Checked as the developer with `mlflow.get_trace`: each of the 4 traces (6–22 spans) has exactly one `harbor_reward` from `harbor-verifier` with matching `harbor.task` metadata (1.0, 1.0, 1.0, 0.0). |

### What the Claude Code run shows
- **SP-created sandboxes get the kit's gateway config.** Claude Code in each trial reported `model_usage_since_last_result` under `austin_choi_coding_agent_sandbox.cap_gateway.coding_default`, as `cap-eval` (the Job's runtime token).
- **The `large-scale-text-editing` miss is the agent's, not the environment's.** The output matched the expected file (`test_input_equiv_expected` passed), but the task's format check failed with `Must execute all 3 macros`: Claude ran them as `:%normal! @x`. The spike's Haiku run passed this task, so a single attempt is noisy. The suite is advisory.
- **Claude Code's cost isn't meaningful here.** Harbor summed Claude Code's `costUSD` to $0.91, but Claude Code marks it `"costBasis":"unknown"` for the org model ID. Billing (`cap_obs.gateway_cost_daily`) is the cost source.
