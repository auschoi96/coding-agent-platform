# M15: what evals should measure when the harness changes (research, 2026-11-17)

The question: every time something in the harness changes (a policy file, a model, an MCP server, a skill, a client version), run evals
against a fixed set of tasks and see whether anything drifted, on work that looks like the adopter's. This file records what outside
studies, Harbor and MLflow say about how to do that, and the measurements behind the gate's new checks (M15 Track E1).

## Outside studies

| Source | What it did | What it found | What the kit takes |
|---|---|---|---|
| HarnessTax, arena.ai blog, 2026-09-16 (`arena.ai/blog/coding-agents-harness-tax`) | 21 model-harness pairs (7 models × Claude Code, Codex CLI, Pi) on the same 30 random tasks each from SWE-bench Lite and Terminal-Bench 2.0; 3 attempts per task; each harness's native config at high effort; 100-turn cap; official evaluators; 10,000-resample bootstrap 95% intervals over task means; one fixed price list for every harness | Harness choice moved success within about ±2% (SWE-bench Lite) and ±5% (Terminal-Bench 2.0) but cost up to 5× for similar success; Claude Code's mean initial context was over 10× Pi's; an alternative harness had the best success rate in 9 of 12 comparisons | Judge token volume and initial context, not only success; compare per task; geometric means of ratios |
| Hugging Face, "The ultimate guide to multi-harness RL", 2026-09-24 (`fineenvs-multi-harness-rl.hf.space`) | Trains a small open model (LFM2.5-2.6B) inside unmodified harnesses with Harbor tasks and sandboxes | Same weights solved 62% under Mini-SWE-Agent and 33% under Claude Code; a score in one harness describes the model in that harness. It cites Zhang et al. (2026): swapping the harness moved one model 13 points, swapping models in one harness 2.5 to 5. The verifier returns several named rewards and the trainer never combines them; a +0.2 "submitted anything" term taught the model to submit at once | Measure the pair as shipped (the kit already gives trials the published config). For frontier models the effect on success is smaller (HarnessTax), so the 62/33 gap is an upper case |
| Arena Agent leaderboard: methodology 2026-06-04 (`arena.ai/blog/agent-arena-methodology`), signal definitions 2026-10-12 (`arena.ai/resources/agent-arena-signals`) | Real user sessions in Arena's agent; component choices randomized ("causal tracing"), effects estimated against an average model with 95% intervals | Signals: confirmed success (the user's explicit yes), praise vs complaint, steerability, bash reliability (agent-caused failures per non-exempt call; a test that finds bugs and a search that finds nothing are successes), tool hallucination (calls to tools that don't exist); cost shown separately | Bash reliability and tool hallucination can be computed by rules from trajectories; praise, complaints and steerability need a judge or a human, and the kit's judges are parked; without randomization a before/after comparison isn't causal |
| Databricks, "Benchmarking Coding Agents on Databricks' Multi-Million Line Codebase", 2026-07-08 | Tasks from recent human-written internal PRs across 10+ languages; held-out tests; harnesses out of the box; no LLM judge ("this rewards sounding right over being right"); every task reviewed by hand; tests rewritten to grade behavior; git history sealed after agents found the answer in it; task complexity analyzed from Unity Gateway logs | The same model and effort through two harnesses differed by more than 2× in cost per task at the same quality, mostly from context per turn; token price is a poor guide to cost per task | The kit's `task-from-pr` method is this method; cost per task, not per token |

## Harbor at the kit's pin (`harbor-framework/harbor@c23909f`, copy in `~/.cap-dev/research/harbor-c23909f`)

- `registry.json`: 80 entries, 75 dataset names (`kumo` has 4 versions, `swe-lancer-diamond` 3); 85 adapter folders under `adapters/`. Ones
  that cover work beyond Terminal-Bench: `featurebench` (feature work), `swebench_multilingual` and `swe-gen-js` (other languages),
  `spider2-dbt`, `bird-bench`, `dabstep`, `spreadsheetbench-verified` (data and SQL).
- Job config (`src/harbor/models/job/config.py`): `datasets[]` with `task_names`, `exclude_task_names` and `n_tasks` (lines 24-152), several
  `agents`, `metrics` (`mean`, `max`, `min`, `sum`, or a `uv-script`, `src/harbor/metrics/`), `extra_instructions`, `source_jobs` (re-grade
  earlier trials without re-running the agent). Skills are per agent (`trial/config.py`, `AgentConfig.skills`).
- Task config (`src/harbor/models/task/config.py`): free-form `metadata` (line 859), per-task `mcp_servers` (463) and `skills_dir` (469).
- A simulated user (`docs-mintlify/jobs/simulate-a-user.mdx`): any Harbor agent as the user, `claude-code`, `gemini-cli`, `codex` or `opencode`
  as the target over the ACP bridge; the doc's SWE-Interact example takes about 50 minutes. Not tried in Databricks Sandboxes.
- Rewardkit (`docs-mintlify/rewardkit/`): file, command, JSON and trajectory criteria; its judge criteria are LLM or agent judges (parked).
  `harbor check` grades a task against a rubric with an agent (`src/harbor/cli/quality_checker/default-rubric.toml`); its criteria make a useful
  checklist for hand review.
- ATIF (`src/harbor/models/trajectories/`): steps with `metrics.prompt_tokens`, `tool_calls[].function_name`, observation results; the agent's
  `tool_definitions` is optional and at this pin only the OpenHands and Strands writers fill it, not Claude Code's or Codex's.
- Network policies exist in the task model, but Databricks Sandboxes have no egress policy (gap 48), so a task's policy isn't applied.
- Telemetry: Hub, upload and publish send results to Harbor's platform; the kit doesn't use them (`HARBOR_TELEMETRY=0`).

## MLflow 3.17.2 (`mlflow/genai/scorers/builtin_scorers.py`)

Most built-in scorers are LLM judges, including the session-level ones (`UserFrustration`, `ConversationCompleteness`) that would map to Arena's
complaint and confirmed-success signals. The deterministic ones are `RegexMatch`, `PIIDetection`, `ResponseLength` and `ToolCallCorrectness`
in exact-match mode. Judges stay parked (decision of 2026-11-04), so MLflow stays the results and review layer: runs, metrics, evaluation
datasets and Review Queues. Codex's own OpenTelemetry traces hold no commands, so the process signals come from Harbor's trajectory, which both
harnesses write (the gateway's trace table does carry Codex tool calls, for the online side).

## Measurements for the gate (M15 E1)

**The trajectory's initial context equals the gateway's.** The first non-sidechain agent step's `metrics.prompt_tokens` matched the first gateway
row's `input_tokens` on a Claude Code trial (22,818; `job-924534207185368`, large-scale-text-editing) and a Codex trial (13,945;
`job-530269143149289`, financial-document-processor). The gateway's `input_tokens` includes cached tokens (22,818 with 22,816 read from cache).
So the initial context is recorded with the trial, from the trajectory, instead of waiting for gateway rows the append-only table can't take later.

**The initial context doesn't vary when nothing changes.** Per-task medians were identical across 4 Claude Code runs (2026-11-15 to 17:
cap-fix-median 22,318, fix-git 22,652, hello-world 22,252, large-scale-text-editing 22,818) and 2 nights of Codex (code-from-image 13,763,
financial-document-processor 13,945; one Codex trial started at 11,883). The kit's policy tier added about 9.6% (`m6-comparison.md`), so the
gate's threshold is 2%, not 10%.

**Input tokens per trial vary 5 to 18% within a task** (coefficient of variation over 5 trials, same runs). The token check therefore uses the
whole 95% interval: a regression only when its lower bound is above +10%. Known answers (`~/.cap-dev/tmp/m15/tests/test_gate_tokens.py`,
6 tasks × 5 trials against 15, 12% noise): no change gives 0.98 (0.92 to 1.05); +30% gives 1.33 (1.27 to 1.39), flagged; +5% isn't flagged.
The minimum detectable rise at that size is about 7 to 10%.

**Backtest: no false flag.** Each of the 6 runs above against up to 3 earlier runs of its harness (nothing in the policy tier changed between
them): token ratios 0.90 to 1.01, initial-context ratios 1.000 to 1.0001; none flagged.

**Failed commands and unknown tools are matched on each harness's own messages:** Claude Code 2.1.312's error results
(`tool_result_is_error`; an unknown tool returns `<tool_use_error>Error: No such tool available: <name>`, in its CLI bundle) and Codex 0.166.0's
headers (`Process exited with code <n>`, `Process running with session ID <id>`, `openai/codex` tag `rust-v0.166.0`, commit `6ff1e1c`, `codex-rs/core/src/tools/context.rs:543-566`;
an unknown tool returns `unsupported call: <name>`, `registry.rs:1098-1099`). On the Codex trial above: 21 tool calls, 8 shell commands with an
exit code, 2 failed. Permission refusals, test runs (by command pattern; installing a runner isn't one) and a search's exit 1 are exempt, so the count is
approximate. An accepted run (MLflow tag `gate.accepted = true`) starts a new baseline: the gate pools only it and later runs, so one
acceptance is enough after an intended change (the verifier showed that pooling it with older runs kept flagging the next night).

**Dollar cost isn't judged at gate time.** `est_list_cost` was set in 1 of 13 gate rows of 2026-11-15 to 17: a Claude Code run from 07:01 UTC was
fully priced by 09:45, the Codex run from the same minute wasn't. Billing is split by model, not by token type, so the gate can't price tokens
either. A dollar check needs a price table the admin provides (M15 E2's profile) or a later alert on the priced view.

**Terraform** (as `cap-ci`, from the branch): `Plan: 0 to add, 2 to change, 0 to destroy`; both tables gain columns in place.
