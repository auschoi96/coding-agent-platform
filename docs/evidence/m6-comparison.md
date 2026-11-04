# Evidence: neutral-harness and control rows, M6 Phase 2 item 11 (2026-11-04)

## Design (project owner, 2026-11-04)
- **Neutral harness: Harbor's `terminus-2`** (version 2.0.0 at `harbor-framework/harbor@c23909f`), a minimal tmux harness. It runs every
  model the same way, so two of its runs differ only in the model, and its rows against the product rows show what each harness adds.
  - It runs in the Job's process, not in the sandbox. It drives a tmux session in the sandbox and installs tmux and asciinema there.
  - It calls the model through litellm, its only general client (the other backend, Tinker, is Thinking Machines' training API). Harbor requires
    litellm anyway and loads it in every run to parse provider/model names. The owner's call: "if harbor requires litellm, lets just use it but pin
    the version". It's pinned (`litellm==1.106.6`, #76) and uses its bundled model map (`LITELLM_LOCAL_MODEL_COST_MAP=True`, #77).
  - Every model goes through the gateway's OpenAI-compatible route, `/ai-gateway/mlflow/v1/chat/completions`, as `openai/<catalog>.cap_gateway.<service>`.
    Both org services answered on it: `coding_default` (Claude Sonnet 5.5) and `coding_codex` (GPT-6.1 Sol).
- **Control rows: Claude Code without the kit's policy tier.** `cap-harbor-regression` with `variant=no-policy-tier` skips the standard tier's
  drop-ins and the permission settings the tier needs (`permission_mode=dontAsk`, `allowed_tools`), so Harbor's default bypass mode applies. It
  keeps the eval drop-in (the coding-agent-mode header, without which sessions start with a 400).
  - Trials have no skills or MCP servers to remove: the custom images have no `ug`.
  - Codex has no kit tier in trials (gap 47), so its product row already runs without one.
- **Gate slots.** A control run has the same suite, harness, model and effort as the product runs. Without a new key, it would become a later
  product run's baseline. So `harbor_trials` and `harbor_gate_results` gained a `variant` column (#78; null means as shipped), and the gate's
  slot includes it. Changes to the policy files themselves stay in the slot, under test.

## Checks before building (2026-11-04)
- **terminus-2 rejects unknown options** (`AgentOptions` is `extra="forbid"`), and a `version` kwarg is only for installed agents. So it can't
  run through `cap-harbor-regression`, whose harbor task always passes Claude Code's `version`, `permission_mode` and `allowed_tools`. It gets its
  own Job, `cap-harbor-terminus`, like Codex.
- **tmux:** none of the four `-sandbox` images has tmux or asciinema. terminus-2 installs both as root (our provider runs root commands through
  `sudo`), within its own install budget. Background processes survive between commands, which tmux needs.
- **Per-trial attribution.** On the OpenAI-compatible route (`/ai-gateway/mlflow/v1`), the gateway recorded only one of four session headers as
  `client_session_id` (gap 55). Other routes weren't tested: Codex rows join on its own route, `/ai-gateway/codex/v1`. Four tagged calls on
  `coding_fast`, each with a different candidate header, got:

  | Header | `client_session_id` in `system.ai_gateway.usage` |
  |---|---|
  | `X-Claude-Code-Session-Id` | the value sent |
  | `X-Session-ID` (terminus-2's own) | null |
  | `session_id` | null |
  | `x-codex-session-id` | null |

  So `cap-harbor-terminus` passes `session_id_headers=["X-Claude-Code-Session-Id"]`, and terminus-2 puts its session ID on every model call,
  summarization calls included. `cap_harbor/results.py` reads that ID from the trial's `agent/trajectory.json` into `session_ids`, which
  `harbor_trial_usage` joins on. Those rows have no `coding_agent`.
- **Model limits:** litellm doesn't know the org services, so the Job passes `model_info` (200,000 input and 32,000 output tokens, zero cost).
  terminus-2 uses the input limit to summarize before the context fills. Costs come from the gateway's usage rows.
- **Integrity:** terminus-2's tools are `bash_command` and `mark_task_complete`. The scan treats both as a shell, so its rules apply.

## Precheck on Databricks
A one-time run as `cap-eval` (`528537867618273`, on a scratch upload of the branch, no results table): terminus-2 on `hello-world` with
`coding_default`, 1 attempt.
- **Outcome:** reward 1.0, 0 exceptions, 45 s in total. Environment setup took 3 s, agent setup (the tmux and asciinema install) 20 s,
  the agent 10 s and the verifier 9 s.
- **What Harbor recorded:** model `austin_choi_coding_agent_sandbox.cap_gateway.coding_default` with provider `openai`, and session ID
  `hello-world__t2Aaaso__agent`. No token is in the run files.
- **Gateway:** two usage rows with that `client_session_id`, both to the primary destination `claude-sonnet-5-5`, requester `cap-eval`. Their
  2,307 input and 233 output tokens match Harbor's counts exactly.
- **Integrity scan (print only):** `clean`. The results row built locally has `harness` `terminus-2`, the session ID and `variant` null.
