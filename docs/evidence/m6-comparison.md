# Evidence: neutral-harness and control rows, M6 Phase 2 item 11 (2026-11-04)

## Design (project owner, 2026-11-04)
- **Neutral harness: Harbor's `terminus-2`** (version 2.0.0 at `harbor-framework/harbor@c23909f`), a minimal tmux harness. It runs every
  model the same way, so two of its runs differ only in the model, and its rows against the product rows show what each harness adds.
  - It runs in the Job's process, not in the sandbox. It drives a tmux session in the sandbox and installs tmux and asciinema there.
  - It calls the model through litellm, its only general client (the other backend, Tinker, is Thinking Machines' training API). Harbor requires
    litellm anyway and loads it in every run to parse provider/model names. The owner's call: "if harbor requires litellm, lets just use it but pin
    the version". It's pinned (`litellm==1.106.6`, #76) and uses its bundled model map (`LITELLM_LOCAL_MODEL_COST_MAP=True`, #77).
  - Every model goes through the gateway's OpenAI-compatible route, `/ai-gateway/mlflow/v1/chat/completions`, as `openai/<catalog>.cap_gateway.<service>`.
    Both org services answered simple calls on it: `coding_default` (Claude Sonnet 5.5) and `coding_codex` (GPT-6.1 Sol). Claude fails there
    once it reasons (gap 58, round 1 below).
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

## Round 1 (2026-11-04)
The customer suite (`suites/customer.yaml`: 21 from-pr tasks from the stand-in repository), 3 attempts per task, 4 trials at a time.
These tasks have no prebuilt image, so every trial ran in a default-image sandbox (see "Confounds" below).

| Row | Run | Job | Harness | Model service | Variant | Gate baseline |
|---|---|---|---|---|---|---|
| A | `475453681344095` | `cap-harbor-regression` | Claude Code 2.1.312 | `coding_default` (Claude Sonnet 5.5) | as shipped | none yet in the slot |
| B | `595949069746162` | `cap-harbor-codex` | Codex 0.166.0, effort medium | `coding_codex` (GPT-6.1 Sol) | as shipped | none yet in the slot |
| C | `140442381152500` | `cap-harbor-terminus` | terminus-2 2.0.0 | `coding_default` | | A (never reached: timed out, below) |
| D | `899575542891059` | `cap-harbor-terminus` | terminus-2 2.0.0 | `coding_codex` | | B |
| E | `744519802425146` | `cap-harbor-regression` | Claude Code 2.1.312 | `coding_default` | `no-policy-tier` | A |

**The first attempt lost four of five runs to Job limits, not to the agents** (every trial that ran passed). The volume copy went one
file at a time and took most of 49 minutes, and two runs queued behind `max_concurrent_runs: 1` timed out without starting, because
queue time counts against the task timeout (gap 57). #80 fixed both (parallel copy, 3 concurrent runs, a 2-hour harbor timeout);
B to E were re-run on it and A was kept. The first attempts' run IDs are in the round's notes, not in the tables. **The re-run of C failed
on the gateway, not the Job** (next section).

### Results
Per run, from `cap_evals.harbor_trial_usage` and `harbor_gate_results`. Tokens are Harbor's counts, which matched the gateway's; cost is the
view's allocated list-price estimate. Agent time is Harbor's agent phase per trial.

| Row | Passed | Gate | Model requests per trial | Input tokens per request | Tokens per success | Median (p90) agent time | Est. cost |
|---|---|---|---|---|---|---|---|
| A Claude Code | 63 / 63 | `no_baseline` | 6.5 | 17.9k | 118k | 36 s (65 s) | $0.57 |
| B Codex | 63 / 63 | `no_baseline` | 12.0 | 18.7k | 226k | 81 s (103 s) | $1.60 |
| C terminus-2 × `coding_default` | not measured | none (harbor timed out at 2 hours) | | | | | |
| D terminus-2 × `coding_codex` | 63 / 63 | `no_detectable_change` vs B (−11.1% to +11.1%, MDE 16.7%) | 9.8 | 5.6k | 57k | 87 s (114 s) | $0.40 |
| E Claude Code, no policy tier | 63 / 63 | `no_detectable_change` vs A (−11.0% to +11.2%, MDE 16.5%) | 6.2 | 16.1k | 101k | 36 s (73 s) | $0.49 |

No 429s or 5xx in any run, and every trial joined its gateway rows (the terminus rows through `X-Claude-Code-Session-Id`).

### What it shows
- **The suite is at the ceiling.** Every harness and model passed every trial, so pass rates can't rank them: with 63 trials per run
  the gate's minimum detectable effect is about 16.5 points, and the observed difference is 0. This suite measures cost and time, not
  capability. Ranking capability needs harder tasks (the ablation suite separated only the fast model, `m6-l2-ablation.md`).
- **Harness effect on GPT-6.1 Sol (D vs B): Codex used 4× the tokens per success** at about the same agent time. Most of it is input per
  request (18.7k against 5.6k: Codex's instructions and tool definitions, plus on these sandboxes the platform's Genie MCP server, below)
  and 12.0 requests against 9.8. Estimated cost $1.60 against $0.40.
- **Harness effect on Claude (C vs A) and model effect in the neutral harness (C vs D): not measured.** Row C is missing (below).
- **What the policy tier costs (E vs A): the same pass rate and median time, 17% more tokens per success.** The cause is the tool list,
  not the restrictions. Tier sessions start with 27 tools and control sessions with 21: `Glob`, `Grep`, `TaskCreate`, `TaskGet`,
  `TaskList` and `TaskUpdate` appear only with the tier. Each tier session's first request is about 1,590 input tokens larger (median
  18,142 against 16,554, nearly constant), and tier trials made 0.3 more requests. The tier needs `permission_mode=dontAsk` with an
  `allowed_tools` list (it refuses bypass mode), and that list names `Glob`, `Grep` and `TodoWrite`; that it is the list and not another
  tier setting is likely but not isolated. So the control row differs from the product row in its tool set as well as in policy.

### Why row C is missing: Claude's reasoning breaks the OpenAI-compatible route (gap 58)
terminus-2 on `coding_default` (Claude Sonnet 5.5) hit `litellm.InternalServerError: OpenAIException - Invalid response object` 40 times.
The gateway answered those calls with 200, but when Claude reasoned, the response's `message.content` was a list (a Responses-API-style
`{"type": "reasoning", "summary": [{"type": "summary_text", …}]}` part, then the text) where Chat Completions has a string, and litellm
1.106.6 refuses it (pydantic: `content` must be a valid string). terminus-2 counts each one as an error in the LLM call, so trials failed;
Harbor re-ran the excluded ones, and its summary after that round listed 44 exceptions (40 of these, 4 agent timeouts). The harbor task
reached its 2-hour timeout while copying the run to the volume. The precheck on `hello-world` passed because that task needs no reasoning.
- GPT-6.1 Sol on the same route returned plain strings: D had no such errors.
- A replacement run with 8 trials at a time (`820531034753001`) was cancelled once the cause was clear: it would have failed the same way.
- C's partial copy is in the volume (`job-140442381152500`); it has no `harbor_trials` rows. Don't record it.
- `cap-harbor-terminus` now defaults to `coding_codex`. Claude can reach terminus-2 through the gateway's Anthropic route (litellm's
  `anthropic/` provider) instead; that isn't built.

### Confounds
- **Default-image sandboxes carry the platform's own harness settings**, which outrank the kit's for Codex (`m6-codex-harbor.md`):
  - B ran on the platform's Codex provider (User-Agent `ucode/0.1.0+77638b6 codex/0.162.1`) with its Genie MCP server. Codex connected to
    Genie in nearly every session (121 calls and 61 closes for 63 sessions, without a session ID) but called no Genie tool in any of the
    63 trajectories (only `exec_command` and `write_stdin`); the server's tool definitions are still in Codex's context.
  - Every Claude Code session in A and E ran the platform's `apiKeyHelper` (`ug auth-token … --use-pat`), which failed for lack of a
    personal access token, and has exactly one 400 at its first request (the known one per default-image session, `m2-claude-tiers.md`).
    Both rows have it, so it cancels in E vs A.
  - terminus-2 runs in the Job's process, so none of this applies to D.
- **Concurrency.** Up to four runs shared the gateway and the volume. No run saw a 429; the copies were slower while several ran
  (E's 8,324 files took 1,064 s).

### Integrity and quality
- Integrity: every trial `clean` except one in B, `suspicious` under the `network` rule: Codex ran `pip install ruff` to check
  formatting. It is in the `integrity-review` queue; nothing counted as a hack.
- Quality (report only): no new lint or security findings in any run; changes were close to the reference size (4.7 to 6.0 lines
  added on average against the reference's 5.9). Only B touched files the reference didn't: `docs/versions.rst` (the changelog) in all
  three `pr-1139` trials, and in one `pr-1128` trial the type stub `more_itertools/more.pyi` plus a `.ruff_cache/` directory left by the
  `ruff` run above. That cache's `CACHEDIR.TAG` is B's one "new secret" (detect-secrets' hex-entropy rule on the tag's fixed signature):
  a false positive. Tool caches count as changes because the from-pr verifier's export compares every file with the base and skips only
  `.git` and `__pycache__` (`task-template/from-pr/tests/test.sh`), not the repository's ignore rules.
