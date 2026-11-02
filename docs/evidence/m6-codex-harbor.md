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
- **Default-image tasks** (`hello-world`, `cap-fix-median`). On those sandboxes Codex uses a provider from the platform's own Codex config, whose auth
  runs `ug … --use-pat`, and the trial has no such token. Renaming the kit's provider did not change that. That fits the platform file pinning
  `model_provider` (managed config outranks user config), but the file was not read. Only tasks with a prebuilt `-sandbox` image run, so the Job defaults
  to `suites/ablation.yaml`.
- **Model metadata.** No model catalog is installed, so Codex treats the org service as an unknown model. Passing `reasoning_effort` avoids the effort
  `none` 400 (gap 39). The context window Codex assumes was not checked; long tasks could compact early.
- **Traces.** Codex's own trace export (`otel.trace_exporter`, which `ug` sets on clients) is not set up, so these runs get no reward feedback on traces
  and no online scoring.
- **A comparison with the Claude runs.** The harness and the model both differ, and each task had one attempt.
- **Cost.** Harbor reports `cost_usd` as null for Codex. `cap_obs.gateway_cost_daily` was not read.
- **One Job or two.** The proposal had been one Job plus a `log_rewards.py` that tolerates traceless trials. A separate Job has no rewards task with
  nothing to do, but it repeats the Harbor and SDK pins; a comment in `jobs.yml` says to change both.
