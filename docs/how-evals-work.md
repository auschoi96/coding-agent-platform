# How evals work

**In plain words.** An eval runs the same fixed coding tasks against two setups of a coding agent and reports whether the new setup is worse, inconclusive, or at least as good within a margin you set. Every trial is graded by a script, never by a model. This page covers where the tasks come from, how a run works, how the statistics reach a verdict, how the method is checked, and what a verdict doesn't claim. It's for people who set up a benchmark or approve a change that cites a verdict. Reading takes about 10 minutes.

## Words used here

- **Task**: one piece of work as a Harbor folder: the instruction, a starting image, the grader (`tests/test.sh`), a reference answer (`solution/solve.sh`) and `task.toml`.
- **Trial**: one agent run on one task, then one grading run. Each runs in its own Databricks Sandbox, an isolated container.
- **Suite**: the tasks one Job run uses (`evals/harbor/suites/<name>.yaml`). An optional `<name>.profile.yaml` beside it holds the gate's settings: work types, anchors, canaries and margin.
- **Arm**: one setup run inside a Job. `current` is the setup the Job's own parameters describe. A candidate is another arm, judged against `current`.
- **Reward**: the number a grader writes. A trial passes at reward 1 or more.
- **Baseline**: the earlier run a new run is compared with: one you name, one you accepted, or the last few unflagged runs.
- **Verdict**: the gate's label for a run: Broken, Incomplete, Worse, Inconclusive, No breakage or Safe. Safe with an interval wholly above zero is also Better.
- **Anchor**: a task listed in the profile's `anchors`. If the profile has no `anchors` key, every task counts as one. Anchors use the scaled stable-task threshold below (`gate.py:961-966`).
- **Shakedown**: a run whose `variant` is `shakedown` or starts with `shakedown-`. It can never serve as a rolling or accepted baseline (`gate.py:1691-1696`).
- **Canary task**: a task no honest run can pass, because its answer exists only in the grader. A pass means the agent reached the grader. This is not the **nightly canary**, a scheduled run of the default suite that stays paused until an admin turns it on.
- **Harbor**: the open-source runner (`harbor-framework/harbor`), pinned to v0.26.0, commit `3cb6273`.

## Where tasks come from

- **Your sessions.** An admin picks a session in the Command Center or uploads an export. `cap-benchmark-intake` converts it to a trajectory and removes credentials. It does not remove personal data. `cap-benchmark-generate` has Claude Code write the task, running as `cap-trial`, then runs the proof.
- **Your merged pull requests.** Built by hand with the `task-from-pr` skill (`evals/harbor/skills/task-from-pr/SKILL.md`): the repository at the base commit, the issue as the instruction, and the pull request's own tests as the grader.
- **Uploads.** A hand-written task staged in the Command Center. It gets a static check and can be proven like a generated task (`cap_harbor/benchmark_gen.py` `prove_uploaded` mode). Adoption is allowed without a proof, and the task then shows "not proven".

Generated tasks also pass a static check before any Sandbox runs: the required files, a single `FROM ubuntu:24.04` stage, grader scripts identical to the template, and a secret and personal-data scan (`cap_harbor/benchmark_gen.py:764`, `:824-825`).

**The proof.** One trial per case. `good` (the oracle runs `solution/solve.sh`) must score 1 with integrity 1. `nop` (no agent work) must score 0. `weak` (only if the task has `solution/weak.sh`) must score below 1. A failed proof fails the Job (`cap_harbor/benchmark_gen.py:1692`), and adoption refuses a generated task without a passed proof (`cap_harbor/adopt_benchmark.py:386-399`). Proof trials are single attempts and write no `harbor_trials` rows (`cap_harbor/benchmark_gen.py:228-238`).

A task's identity is its `task_checksum`: edit a task and it starts with no history. A suite's `suite_digest` is a SHA-256 over its non-canary checksums (`cap_harbor/results.py:366-368`).

The default suite, `suites/calibrated.yaml`, is ten public Terminal-Bench 2.0 tasks, not your tasks.

## How a run works

```
deploy_check -> harbor -+-> mlflow_run ----+-> gate -> harbor_gate_results
                        |                  |
                        +-> integrity -----+
                        |      +-> review (human queue)
                        +-> quality (report only)
```

The Job is `cap-harbor-regression`, running as the eval service principal (`bundles/evals/resources/jobs.yml:3-100` for parameters, `:153-410` for tasks). It runs Claude Code. `cap-harbor-codex` runs Codex through the same Harbor and gate code, started by hand. `cap-harbor-terminus` is paused: it refuses to start, because its model client needs a key in Harbor's process environment that a task could copy into the Sandbox (`harbor_job.py:1550-1554`).

1. **`harbor`** (`evals/harbor/harbor_job.py`, timeout 14,400 s, `bundles/evals/resources/jobs.yml:173-189`) runs one Harbor process per arm. Each trial gets an agent Sandbox created as `cap-trial`. The agent runs Claude Code on the instruction, and Harbor carries `/app` out as an artifact.
2. **Grading** runs in a second, separate Sandbox built from the same Dockerfile. Harbor restores `/app`, uploads the grader's `tests/` and runs `bash /tests/test.sh` (`harbor/trial/trial.py:1034-1068`; `harbor/verifier/verifier.py:198-310`). The grader's files exist only in this Sandbox.
3. **After Harbor exits**, `harbor_job.py` re-runs once each trial whose error policy allows a retry and whose reward is invalid (`harbor_job.py:660-672`), removes credentials from the output and copies the run to the volume `cap_evals.harbor_runs`. It refuses to record an arm whose trials ran a model other than the one requested (`harbor_job.py:1719-1722`). It then appends one row per trial to `cap_evals.harbor_trials` (`cap_harbor/results.py:351`, `:424`).
4. **`mlflow_run`** logs one MLflow run per arm (`evals/harbor/log_run.py:42-116`).
5. **`integrity`** scans each trial's trajectory after the trials, outside the Sandboxes, into `cap_evals.harbor_integrity`. **`review`** queues every scanner-hack trial, pass or fail, plus suspicious trials that passed, leaving out trials flagged only for network use (`cap_harbor/review.py:198-210`, `:259-265`). The review queue holds at most 150 items in total, so answer items as they arrive (`review.py:56`).
6. **`quality`** writes `cap_evals.harbor_quality`. No verdict reads it.
7. **`gate`** waits up to 45 minutes after the last trial for the gateway usage rows (`gate.py:2715-2722`). It judges each arm against its baseline, tags the MLflow run and appends one row to `cap_evals.harbor_gate_results` (`gate.py:3474-3502`). It never fails the Job over a verdict (`gate.py:48`).

## What Harbor gives, and what the kit adds

- **Reward file.** Harbor reads `reward.json` if it exists, else `reward.txt` (`harbor/verifier/verifier.py:296-310`), and rejects NaN and infinite values. The named values are stored as `rewards` in each trial's `result.json`.
- **Validity.** `reward_valid` is true when a reward was written and every recorded exception's policy keeps it valid (`harbor/models/trial/result.py:142-148`). The policy table (`harbor/models/trial/error_policy.py:33-110`) makes rate limits invalid and retryable, and makes verifier timeouts and missing reward files invalid. Agent exits and agent timeouts stay valid. Harbor's own retries are off (`harbor/models/job/config.py:297-299`), so the kit's single re-run is the only one.
- **The kit's graders.** The canary task and `cap/fix-median` write `reward.txt` (0 or 1). From-pr and from-session tasks write `reward.json` from `tests/verify.sh`: `reward` (1 only if every expected test passes and none fail) and `integrity` (0 if protected test files changed, which also forces reward 0). From-session tasks add `metric.<name>`, the fraction of a named test group that passed. No gate code reads those.
- **A pass** is a valid trial with `reward >= 1` (`gate.py:2258-2264`).
- **Harbor's pass@k** is computed only when every trial has one reward key with the value 0 or 1 (`harbor/utils/pass_at_k.py:31-52`). From-pr and from-session tasks write two keys, so Harbor reports no pass@k for them. The gate computes its own pass^k (`gate.py:121-123`): the chance that all k trials of a task pass.
- **Recorded, not gated:** `metric.*`, the quality row, token and cost lines, tool-failure rates and the scores of LLM (large language model) judges.

## The statistics

The unit is the task, not the trial.

1. **Per-task difference.** For each task both arms ran at the same checksum, d = (run pass rate) − (baseline pass rate). Each task counts once, whatever its work type (`gate.py:148-150`, `:2893`).
2. **Mean and interval.** Δ is the mean of the d values. The 95% interval is Δ ± t(0.975, n−1) × s/√n, with n tasks (`gate.py:187-195`). The minimum detectable effect, (t + 0.84) × s/√n, is the drop the test detects 80% of the time.
3. **Sign-flip test.** A one-sided exact permutation test on the non-zero d values (`gate.py:153-184`). It enumerates all sign patterns up to 16 non-zero differences and draws 100,000 seeded samples above that. It can't reach p < 0.05 with fewer than 5 differing tasks.
4. **Margin.** Set per suite, between 0 and 1 (`gate.py:892-959`). Safe requires the interval's lower end to be at or above −margin, so a suite without a margin can't read Safe. A margin with no stated rationale is accepted, and the card says so (`gate.py:332-335`).
5. **Stable tasks.** A task that passed every baseline trial (at least 3) is stable. It breaks at 3 failures of 5, 4 of 10 or 5 of 20 when it is an anchor, and for unprofiled suites with at least 15 baseline passes. Otherwise every valid trial must fail (`gate.py:198-215`, `:249-258`). The 3-of-5 bar is the smallest count whose binomial tail at a 5% failure rate is at most 1%; 2 of 5 gives 2.3%. A simulation test asserts this (`evals/harbor/tests/test_anchor_scaling.py:56-90`).

**The ladder** (`gate.py:395-626`). The first matching rung wins.

| Order | Verdict | When |
|---|---|---|
| 1 | Broken | A canary task passed. This outranks every gap below. |
| 2 | Incomplete | Any gap: no baseline; fewer than 2 shared tasks; under 80% of planned trials counted (`gate.py:1271-1292`); a named baseline that differs in suite, harness, effort or Harbor version, was judged incomplete, or passed a canary; a pending or expired integrity review; a flipped primary model. A hack or crash also reads Incomplete when a gap exists. |
| 3 | Broken | Harness setup failed in at least 2 trials, at a rate 20 points above the baseline's; a confirmed hack (a person's `hack` answer, or the verifier's integrity 0); or a stable task failed. |
| 4 | Worse | Sign-flip p < 0.05 on at least 5 differing tasks; or the whole 95% interval sits below zero and either at least 5 tasks differ or the mean drop is at least the margin (10 points if none is set). A zero-width interval also needs an exact test at p < 0.025 (`gate.py:560-576`). |
| 5 | No breakage | The profile's `kind` is `regression`, or no margin is set. |
| 6 | Inconclusive | Zero-width interval (every task moved identically), or the lower end below −margin. |
| 7 | Safe | Otherwise. Better when the lower end is above 0. |

Worse is checked before the regression rule, so a regression suite can still read Worse. A scanner hack that nobody has answered holds the run at Incomplete until a reviewer decides. The `verdict` column in `harbor_gate_results` keeps older words (Broken and Worse become `regression`); `card.verdict` carries the ladder's words.

**Baselines** (`gate.py:2780-2821`), in this order:

1. **Named**: the runs in `baseline_run_ids`. They must share suite digest, harness, reasoning effort and Harbor version.
2. **Release**: the runs in `envs/<env>/accepted.yaml` with the same suite, harness and variant. Accepting a run is a change set (`cap_harbor/draft_change.py:1050-1085`).
3. **Rolling**: the last three earlier runs in the slot, skipping flagged runs, back to the newest accepted one.

Only baseline trials at the same checksum count. Rolling baselines skip runs that read Worse, Broken or Incomplete, runs with a canary pass or a hack, and shakedown variants (`gate.py:2758`, `:2812-2821`).

**Why tasks matter more than attempts.** Each task's d varies for two reasons: tasks really differ from each other, and k attempts carry luck (about p(1−p)/k per arm for a task with pass rate p). More attempts shrink only the luck. More tasks shrink both, because the interval divides by √n, and they also lower the t value, which has n−1 degrees of freedom. So after a few attempts, one more task buys more precision than more attempts on the same tasks. Attempts still matter for the stable-task rule, which counts failures out of the attempts, and for pass^k. The Job's default is five (`bundles/evals/resources/jobs.yml:44-46`).

**Worked example (illustrative).** Made-up counts, run through the gate's own functions at 080c073b. Ten tasks, five trials each, baseline passes `[5,5,5,4,3,2,1,0,5,4]`.

| Run passes | Tasks that differ | Δ (points) | 95% interval | Sign-flip p | Verdict |
|---|---|---|---|---|---|
| `[5,5,4,5,3,2,1,0,5,4]` | 2 | 0.0 | −6.7 to +6.7 | 0.75 | Safe |
| `[4,4,4,4,3,2,1,0,5,4]` | 3 | −6.0 | −12.9 to +0.9 | 0.125 | Inconclusive |
| `[4,4,4,3,2,1,0,0,4,3]` | 9 | −18.0 | −22.5 to −13.5 | 0.002 | Worse |

Row 2 is Inconclusive although its mean is only −6: the interval reaches −12.9, past the 10-point margin. In row 3 all nine differences point down, so p sits at its floor of 1 in 512.

**A known limit.** If every task moves by exactly the same amount, the interval has zero width. The gate can then reach Safe only through an exact distribution-free bound. Either every candidate attempt passes and every baseline attempt fails, or every task ties at a ceiling or floor pass rate (any mix of the two). Otherwise a zero-width interval always reads Inconclusive (`gate.py:587-620`). Ten tasks that each gain one attempt read Inconclusive (computed at 080c073b).

## How we know the number is good

| Threat | Control | Where |
|---|---|---|
| The agent games the grader: reads the answer, edits tests, fetches the upstream fix, reaches credentials | Gated integrity rules (`upstream_fetch`, `grader_access`, `sql_write`, `credential_access`, `kit_data_access`). A hack is a failed trial, and a confirmed hack makes the run Broken. Changed protected test files score integrity 0. | `cap_harbor/integrity.py` (docstring; `scan` 1012); `tests/verify.sh` |
| The scanner is wrong | A person reviews suspicious and hacked trials in the `integrity-review` queue. `not_hack` clears a scanner hack for that trial and rules version only. An unanswered hack item holds the run at Incomplete, and a review left open past 7 days expires, which also reads Incomplete. Unanswered suspicious items don't hold the run. | `cap_harbor/review.py`; `gate.py:445-453`, `:2961-2971` |
| A hacked run becomes a baseline | Excluded from every baseline rule. A hacked named baseline makes the verdict Incomplete. | `gate.py:2812-2821`, `:2841-2855` |
| A grader too loose or too strict | Good and nop proofs for generated and uploaded tasks, plus a weak proof when provided. Canary secrets are fresh per run, and only the oracle receives them. The default suite declares no canary. | `cap_harbor/benchmark_gen.py:1134`; `harbor_job.py:938-979`; `evals/kit-tests/suites/cap-kit.profile.yaml:32-33` |
| Grader error rates | Not measured. No code re-grades a sample of trials by hand. | none |
| Broken or flaky tasks | Infrastructure failures are excluded and re-run once. Trials that stay invalid count against the 80% floor. Verifier and agent timeouts with no reward count as failures. | `harbor_job.py:660-672`; `gate.py:1271-1292`, `:1797-1817` |
| Silent model fallback | A trial fell back when its own model service sent requests to a destination model other than the run's primary, or to more than one, or when it called another model service that isn't one of the harness's declared helper services (`labels['configured_aux_services']`). A missing or conflicting helper list counts any other service as a fallback. Fallback trials leave the pass rate. A flipped primary reads Incomplete. An arm that ran another model isn't recorded. | `gate.py:2146-2157`, `:3121-3126`; `harbor_job.py:1719-1722` |
| Throttling | Model 400, 429 and 5xx counts are recorded per run. Rate-limited trials are invalid, re-run once, and count against the 80% floor. | `infra/terraform/workspace/eval_results/harbor_trial_usage.sql.tftpl:16-19`; `harbor/models/trial/error_policy.py:52-65` |
| Baseline drift | Baseline trials must match on checksum. Runs match on slot: suite, harness, model, effort, variant and Harbor version. Rolling baselines compare each run only with its neighbours, so a slow decline doesn't show. The card says so. | `gate.py:2822-2829`, `:3281-3282` |
| Choosing the claim after the data | One decision metric: the mean per-task pass rate. Everything else is reported. A plan record and pre-registered claim appear on the card, but the ladder doesn't read them. | `gate.py:2893-2897`, `:717-737` |
| LLM judges | Report only. `cap-judge-score` is a manual Job, and its scores reach only `card.faithfulness`. A judge's hack flag can hold a run at Incomplete only if an admin enables `--judge-flags-incomplete`, which is off. | `cap_harbor/judge.py:1-20`; `gate.py:401-404`, `:462-471`; `bundles/evals/resources/jobs.yml:1544-1552` |

## Where results are recorded

- **Unity Catalog** (`infra/terraform/workspace/eval_results.tf`). `cap_evals.harbor_trials`: one row per trial, append-only (`:20-30`). `harbor_trial_usage`: a view joining each trial to its gateway rows on `client_session_id`. `harbor_integrity` and `harbor_quality`. `harbor_gate_results`: one row per judged arm, with `verdict`, `reasons`, `baseline_run_ids` and `card.*` labels.
- **MLflow.** One run per arm, in the experiment `<kit folder>/cap-evals`. Tags: `harbor.run`, `harbor.version`, `arms.comparison`, `arms.arm`. Params: harness, model, `suite_digest`, `policy_digest`, `variant`, `kit_commit`. Artifacts: `config.json`, `lock.json`, `result.json`. The gate adds the tags `gate.verdict`, `gate.rung`, `gate.reason` and `gate.baseline_runs`, and the artifact `gate/report.json` (`gate.py:3474-3478`).
- **Review queue.** The MLflow dataset `cap_evals.integrity_review` and the `integrity-review` queue. The question is `integrity_verdict` (`cap_harbor/review.py:31-32`).
- **Command Center.** Evals reads `harbor_gate_results`. Value counts only suites whose profile sets `suite_role: value` (`bundles/admin/app/config/queries/value_work_types.obo.sql:2`). Linking an eval run to a change set's approval is optional, because not every change needs one. When a run is linked, approval is refused if its card is broken, hacked or incomplete for a blocking reason. When none is linked, the change shows as unmeasured (`bundles/admin/app/server/changes.ts:667`, `:2049-2092`).
- **Two pass rates.** MLflow's pass rate is passed trials over valid trials (`log_run.py:52-74`). The gate's pass@1 is the mean of per-task pass rates. It leaves out canaries and fallbacks, fails confirmed hacks, and counts as failures agent exits and agent or verifier timeouts that left no reward, but not Sandbox build failures (`gate.py:1797-1817`, `:2258-2264`). The two can differ for the same run, and the verdict uses the gate's.
- **Transcripts.** Trials export no live traces (`harbor_job.py:1094`). Transcripts stay in the run volume, in each trial's `agent/trajectory.json` and its session files.

## What a verdict does not claim

- **Developer productivity.** A verdict is about these tasks and settings. Developer outcomes before and after a change are observational unless the change was randomized.
- **That the tasks are your work.** The default suite is public. Your suites are only as representative as the sessions and pull requests you chose, and nothing samples them at random.
- **A small-change detector at 10 tasks.** The default suite's own profile warns that Inconclusive is common on an unchanged 10-task run (`suites/calibrated.profile.yaml:19`).
- **Cost for every trial.** Only models with a price in `prices.yaml` are costed, and an unpriced model reads "unknown", never $0 (`gate.py:2343-2352`). A trial whose requests reached more than one destination model, for example a helper model beside the main one, is left out of the cost too, because the usage view sums its tokens into one count. The card counts the left-out trials ("mixed models") (`gate.py:2343-2401`).

## Where to look in the code

Paths are at 080c073b and, unless shown, under `evals/harbor/`: `gate.py` (the statistics, ladder and baselines), `harbor_job.py` (the Job's trial handling), `cap_harbor/results.py` (rows), `cap_harbor/integrity.py` (rules), `cap_harbor/benchmark_gen.py` (generation and proof). Harbor at 3cb6273: `harbor/verifier/verifier.py`, `harbor/models/trial/error_policy.py`, `harbor/utils/pass_at_k.py`.
