# Evidence: a default online scorer that the kit deploys (2026-11-02)

**Removed (2026-11-04, project owner).** The kit no longer deploys an LLM judge: `register_scorers.py`, the Job `cap-register-scorers` and
the variable `scorer_judge_model` are gone, and `task_correctness` was deleted from `cap-evals` (`delete_scorer`; Databricks then paused the
experiment's trace-metrics job). Grading is Harbor's verifier tests; integrity and quality are fixed rules and tools. This file is history.

**Status (2026-11-03): experimental, never a gate** (project owner). Harbor's verifier rewards are the pass/fail signal. Later the same day the judge
wrongly failed 7 of 17 correct solutions on tasks whose evidence is an image or PDF (last section).

M6 L3. The project owner asked for "a default one that deploys like correctness". MLflow's built-in `Correctness` judge needs an expected
answer, which live traces do not have, so the default is `task_correctness`: a yes/no judge that reads the whole trace of a coding-agent session
and says whether the agent did what the user asked. Databricks runs it on new traces of the experiment and attaches the verdict as feedback.

## How it deploys
- **There is no bundle resource for a scorer** (the bundle schema has none). Registration is an MLflow SDK call: `judge.register(experiment_id=…)` then
  `.start(sampling_config=ScorerSamplingConfig(sample_rate=…))`. For traces stored in Unity Catalog the experiment also needs a monitoring warehouse
  (`set_databricks_monitoring_sql_warehouse_id`). So the kit ships `evals/harbor/register_scorers.py` (about 60 lines, in the one folder where custom code is allowed)
  and a Job, `cap-register-scorers` (`bundles/evals/resources/scorers.yml`), that runs it as `cap-eval`. It is idempotent: a scorer with the same name is replaced.
- **Run it after the first deploy and whenever the judge text or model changes:** `databricks bundle run cap_register_scorers`. The judge model is the bundle variable
  `scorer_judge_model` (default `databricks:/databricks-gpt-5-4`); the experiment is `cap-evals`.
- **Owner.** Databricks's docs say the monitoring job runs as the identity that first registered a scorer on the experiment. Here that is `cap-eval`, the same principal
  that runs the Harbor Job and holds `SELECT`/`MODIFY` on the `cap_evals_*` trace tables. During development I first registered it as the developer.

## What was tried
1. **Developer registration with the managed default judge** (model unset, which MLflow turns into `databricks`; it needs the `databricks-agents` library). Registered on `cap-evals` and
   `cap-coding-agents` at sample rate 1.0. Within 15 minutes 33 of the 52 `cap-evals` traces had a verdict: 7 booleans (all 7 agreed with Harbor's verifier reward) and
   **26 errors**, all "Invalid JSON response from Databricks judge": the judge wrapped its JSON in prose and MLflow's strict `json.loads` rejected it (identical code in 3.17.2 and `master`).
2. **Other judge models, offline** over the same traces (the 52 `cap-evals` traces have verifier rewards: 49 pass, 3 fail):

   | Judge model | Traces judged | Agree with verifier | Notes |
   |---|---|---|---|
   | `databricks:/databricks-claude-opus-5-5` | 52 | **52** | |
   | `databricks:/databricks-gpt-5-4` | 51 | **51** | the 52nd call failed on a local CLI token error, not on the judge |
   | `databricks:/databricks-claude-haiku-5-5` | 50 | 48 | 2 false fails; 2 more calls hit `REQUEST_LIMIT_EXCEEDED` at 5 parallel calls |
   | `databricks:/databricks-claude-sonnet-5-5` | 10 | 8 | on the 10 traces the default judge failed; 2 replies unparseable |
   | `databricks:/databricks-gpt-5-4-mini` | 10 | 6 | on the same 10; 4 false fails |
   | managed default (no model) | 33 | 7 | 26 parse errors online; it is the reason the other models were tried |

   `gpt-5-4` was chosen as the default: it matched the verifier as often as `claude-opus-5-5` and is the smaller model. I assumed, and did not measure, that it costs less.
3. **Deployed, run as the service principal.** `cap-register-scorers` run `18920047302648` (as `cap-eval`) registered the scorer on `cap-evals` with `gpt-5-4`. Then Harbor run
   `676889538980771` (4 trials) created 4 new traces. Checked every 3 minutes: no verdicts at 09:47Z, **all 4 judged at 09:50Z, all 4 agree with the verifier, 0 errors**
   (so about 10 to 13 minutes after the traces appeared; the docs say to allow 15 to 20 minutes).
4. The registration on `cap-coding-agents` made in step 1 was deleted afterwards.

## What it does not show
- **A tiny sample.** 52 traces, 3 verifier fails. Agreement with the verifier is not the same as being right; the Harbor verifier is a test script, and these are short tasks whose (More failing traces were judged later the same day: see the last section.)
  trace ends in test output. How the judge does on real developer sessions is unknown.
- **No tuning or alignment.** The judge text is a first draft. No held-out agreement study, no MemAlign (M6 L4).
- **Re-registering does not re-judge old traces.** After the replace in step 3 the 32 old error verdicts and 12 never-judged traces stayed as they were; only new traces got the new judge.
  The first registration did judge a backlog (33 of 52 within 15 minutes), so what Databricks scores at registration time is not pinned down.
- **Cost and governance.** Judge calls go to workspace foundation-model endpoints under the monitoring identity, not through the kit's org model services, so the kit's rate limits,
  kill switch and spend limits do not cover them. Whether they show in `system.ai_gateway.usage` was not checked. Spend was not measured.
- **Only `cap-evals`.** `cap-eval` has no grants on the `cap_agents_*` tables (`m1-evals-bundle.md`), so scoring `cap-coding-agents` needs those grants (and the row filter's reader list) first. Not tried.
- **Judge endpoint limits.** `claude-haiku-5-5` hit request limits offline at 5 parallel calls. Online behaviour under a burst of traces was not tested.
- **A service principal owns it.** The Databricks sweep that deleted every kit service principal on 2026-11-01 would end the monitoring job along with `cap-eval`; re-run the Job after re-bootstrapping.
- **The managed-default judge** was not retried with a different prompt; only its parse failure and the model alternatives above were tested.

## More failing traces, and a blind spot (2026-11-02, evening)
The 5-attempt ablation round (`m6-l2-ablation.md`) gave new Claude Code traces with verifier rewards. They were judged **offline** with the kit's judge
text (imported from `register_scorers.py`) and `databricks:/databricks-gpt-5-4`, the same as the online scorer. Online verdicts were not read.

| Traces | Verifier pass / fail | Judge agrees on passes | Judge catches the fails |
|---|---|---|---|
| `coding_fast`, run `459324560228795` | 7 / 2 | 5 of 7 | **2 of 2** |
| `coding_default`, run `772021928969954` | 10 / 0 | 5 of 10, then 6 of 10 on a second pass | — |
| Morning ablation traces, re-judged now | 10 / 2 | 10 of 10 | 2 of 2 |

- **It caught every real failure:** 2 of 2 new ones, and 5 of 5 counting the original set.
- **It wrongly failed 7 correct solutions** (in the first pass), all on tasks where the agent read an image or PDF with the Read tool:
  6 `code-from-image` and 1 `financial-document-processor`. Its reasons, paraphrased: the trace doesn't show the agent decoding the image, only hashing the raw PNG bytes with guessed salts.
- **The trace can't show it.** What the agent saw in the image or PDF isn't in the trace. In `code-from-image` the pseudocode is
  `sha256(sha256(image) || first 10 bytes || "0000TBENCH-SALT")`, per the task's reference solution (`harbor-framework/terminal-bench-1`
  `original-tasks/code-from-image/solution.sh`), and the agents ran exactly that. The verifier was right and the judge was wrong.
- **Not stable on these tasks.** A morning pass that did the same thing (read the image, hash with guessed salt variants) was judged correct, and a second
  pass over the 10 `coding_default` traces flipped one verdict from no to yes.
- **Consequence.** Read `task_correctness` as a weak signal on any task whose inputs are images or documents. Tuning it is M6 L4 (alignment); the judge text was
  not changed here.

**Filter.** Codex trials now export traces to the same table (`m6-codex-harbor.md`), about 37 per session, and none holds the conversation. The Job now
registers `task_correctness` with `--filter "trace.name = 'claude_code.interaction'"` (`ScorerSamplingConfig.filter_string`; the trace search filter
accepts `=` but not `IN` or `OR`). Re-registered as `cap-eval` at 21:20Z.

