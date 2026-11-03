# Evidence: Codex through the Harbor eval Job (2026-11-02)

A second harness for the eval layer. The new Job `cap-harbor-codex` (`bundles/evals`, Job `710470499279224`, run as `cap-eval`) runs Harbor's Codex
agent (Codex `0.166.0`) on the org service `coding_codex` through the gateway's Codex route. It uses the same orchestrator, sandbox provider, identity and
volume as `cap-harbor-regression`.

## What changed
- **`evals/harbor/harbor_job.py`:** with `--agent codex` it sets `OPENAI_BASE_URL=<host>/ai-gateway/codex/v1` and `OPENAI_API_KEY=<the Job's token>`
  instead of the Anthropic pair, and passes none of Claude Code's trace settings.
- **`evals/harbor/codex/config.toml`:** a custom Responses provider `cap_gateway` (`wire_api = "responses"`, `env_key = "OPENAI_API_KEY"`), passed as
  Harbor's `config` agent kwarg. Harbor merges it with the base URL and uploads it as `$CODEX_HOME/config.toml`.
- **`bundles/evals`:** Job `cap-harbor-codex` with parameters `suite` (default `suites/ablation.yaml`), `model`
  (`openai/<catalog>.cap_gateway.coding_codex`), `reasoning_effort` (default `medium`), `attempts` and `n_concurrent`, and the variable
  `codex_version` (`0.166.0`, as in `clients/Dockerfile`). No rewards task.

## Runs
One attempt per task, reasoning effort `medium`, deployed to dev as `cap-ci` from the branch.

| Run | Under test | Suite | Prebuilt-image tasks | Default-image tasks |
|---|---|---|---|---|
| `734779941883276` | Harbor's built-in `openai` provider | `regression` | 0 of 2: `NonZeroAgentExitCodeError`. In `fix-git`'s exception text, Codex failed to connect a Responses WebSocket, then the turn failed with `BAD_REQUEST` "Protocol violation" | 0 of 2: `AgentAuthenticationError`. The provider's auth command `ug auth-token … --use-pat` found no token |
| `651445798918712` | Custom provider named `Databricks` | `ablation` | **2 of 2** (`code-from-image`, `financial-document-processor`) | none in the suite |
| `128012553557871` | Same | `regression` | **2 of 2** (`fix-git`, `large-scale-text-editing`) | 0 of 2: config error "provider auth cannot be combined with env_key" |
| `1086679386201611` | Provider renamed `cap_gateway` | `regression` | **2 of 2** | 0 of 2: `AgentAuthenticationError` again (the same `ug … --use-pat` message) |

Harbor's agent-phase time for the four passing trials in runs 2 and 3: 38 s, 90 s, 63 s and 102 s.

## Gateway side (runs 2 and 3)
- **48 requests** on `coding_codex` from `cap-eval`, 19:59 to 20:08Z, all `200`: `api_type openai/v1/responses`, destination `gpt-6-1-sol`,
  attributed as `coding_agent codex`, `agent_version 0.166.0` (`cap_obs.gateway_requests`).
- **Tokens match Harbor exactly.** Summed over the four passing trials: 835,789 input and 7,232 output, both in Harbor's `result.json` and in the usage rows.
- **Run 1 left no `coding_codex` rows.** Neither the auth failure (before any request) nor the refused WebSocket reached the usage table, so the kit's
  success-rate alerts cannot see that kind of failure. Run 4's rows were not read (usage lag).

## What it shows
- **The eval Job is not Claude-only.** Codex ran through the same orchestrator, sandbox provider, identity and gateway as the Claude trials. Its traffic
  is attributed like a client's, and its token counts can be checked against the gateway's.
- **The gateway's Codex route needs the Responses API over HTTP.** With Codex's built-in `openai` provider the trial died on the WebSocket attempt.
  With a custom provider every request was a `200`. `ug`'s client config uses a custom provider too (`m3-codex-skills.md`).

## What it does not show
- **Kit policy.** Harbor always launches `codex exec --dangerously-bypass-approvals-and-sandbox` (`src/harbor/agents/installed/codex.py` L2051, at the pin
  `c23909f` and at `main` `a81b92d`), and the kit's Codex standard tier refuses that flag. So the tier is not installed (gap 47). Claude trials do run under
  the standard tier, so the two Jobs do not measure the same thing.
- **Default-image tasks** (`hello-world`, `cap-fix-median`), at first. On those sandboxes Codex used the platform's provider, whose auth runs
  `ug … --use-pat`, and the trial had no such token; renaming the kit's provider did not change that. **Fixed later the same day** (below).
- **Model metadata.** No model catalog is installed, so Codex treats the org service as an unknown model. Passing `reasoning_effort` avoids the effort
  `none` 400 (gap 39). The context window Codex assumes was not checked; long tasks could compact early.
- **Traces**, at first: Codex's trace export was not set up. **Set up later the same day** (below), but the traces don't carry the conversation.
- **A comparison with the Claude runs.** The harness and the model both differ. (A 5-attempt round on the ablation suite is in `m6-l2-ablation.md`.)
- **Cost.** Harbor reports `cost_usd` as null for Codex. `cap_obs.gateway_cost_daily` was not read.
- **One Job or two.** The proposal had been one Job plus a `log_rewards.py` that tolerates traceless trials. A separate Job has no rewards task with
  nothing to do, but it repeats the Harbor and SDK pins; a comment in `jobs.yml` says to change both.

## Follow-ups the same evening (2026-11-02)
**Why default-image tasks failed.** Read in a default-image sandbox started for the purpose (and deleted afterwards): the platform writes
`/etc/codex/managed_config.toml` with `model_provider = "Databricks"`, `model = "<catalog>.cap_gateway.coding_codex"`, a provider with the gateway's Codex
route, a fixed `User-Agent` of `ucode/0.1.0+77638b6 codex/0.162.1`, auth `ug auth-token --host … --profile DEFAULT --use-pat`, and a Genie MCP server
through `ug mcp-proxy … --use-pat`. Managed config outranks user config, so the kit's provider never applies there. In the same kind of sandbox,
`ug auth-token … --use-pat` printed the value of `DATABRICKS_BEARER` when it was set (tested with a fake value).

**Fix.** `harbor_job.py` passes the Job's token to Codex trials as `DATABRICKS_BEARER`. Run `819691960307869` (regression suite, one attempt): **4 of 4**,
both default-image tasks included, no errors.
- **Side effects on default-image trials.** Their usage rows say `codex 0.162.1`, from the platform's fixed `User-Agent`, while Harbor installed and recorded
  0.166.0 (the same kind of misattribution as gap 22 for Claude Code). They also start the platform's Genie MCP server: 6 `genie_one_mcp` requests in that run.
  Prebuilt-image trials use the kit's provider and have neither.

**Trace export.** `harbor_job.py` adds an `otel` table to the kit's Codex config at run time: `trace_exporter` OTLP/HTTP to the workspace endpoint with the
run's token and the eval spans table, `span_attributes` `harbor.run`/`harbor.task`/`cap.env`, `log_user_prompt = true`, and `metrics_exporter = "none"`
(the default follows Codex's analytics setting). Codex 0.166.0 reads all of these from `config.toml` only (`codex-rs/config/src/types.rs` `OtelConfigToml` at
tag `rust-v0.166.0`).
- **What landed** for the 4 trials of run `819691960307869`: 147 traces, service `codex_exec`. Four have the root span `turn/start` and carry the session's
  work (528 to 2,998 spans, 0.2 to 1.0 MB of attributes); the other 143 are small bookkeeping traces (`auth` 55, `fs.read_file` 13, `persist_rollout_items` 16, …).
- **No conversation in them.** The hello-world prompt text appears in none of the four `turn/start` traces. `log_user_prompt` did not put prompts into spans.
- **So the online scorer skips Codex.** Without a filter it would have judged all 147 traces. `register_scorers.py` takes `--filter`, and the Job registers
  `task_correctness` with `trace.name = 'claude_code.interaction'`. The trace search filter accepts `=`, but not `IN` or `OR`, so one scorer covers one
  trace name.
- **No reward feedback** for Codex either: `log_rewards.py` matches Claude Code session files. Matching Codex traces to trials was not built, and
  whether Codex spans carry a per-session ID was not checked.

