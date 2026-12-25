# Evals for the organization's own work

Install step 8, or any time the admin asks for evals of what their coding agents do. You build, with the admin, a suite of tasks that
looks like their developers' work, prove every task, calibrate the suite, and make it the one the nightly and after-change runs use. The
rules in `SKILL.md` apply throughout: commands in the reply, one question at a time, setup never blocks, finish the job.
`evals-reference.md` has the pieces, the task sources, the review checklist, the costs and the run commands; load it now.

```
→ 1  Where things stand (read-only)
→ 2  Explain how the evals work: print the box below
→ 3  Interview: six questions, one at a time, in the wording below
→ 4  Propose the suite: a table, its cost per night and what it can detect; one yes
→ 5  Build the tasks and the suite on the branch; review each task with the admin
→ 6  Ship the files (the admin's evals deploy), then prove every task: oracle 1, nop 0, no model tokens
→ 7  Calibrate (a yes with its cost), cut the suite, finalize the profile
→ 8  Make it the environment's suite, deploy, offer to turn the runs on
→ 9  Hand over: the decisions file and the summary, printed in the reply
```

**Where the steps go.** Every step the admin runs or says yes to goes in the reply and in the decisions file,
`.kit-admin/evals-$KIT_ENV.md` (`evals-reference.md`, "The decisions file"), or in the file the admin named.

**Unattended** (nobody there to answer, `SKILL.md`, "Answers given up front, and unattended runs"): the written request answers the
interview and is the yes for the repository edits only. Clone or test an admin's repository only if the request names it; otherwise
list its pull-request tasks as open. Do steps 1 to 5, then write steps 6 to 8 into that file as waiting for the
admin's yes, each with its commands: the `bundles/evals` deploy (validate and plan, a stop, then the deploy), the oracle and nop
runs of the new suite, the calibration run with its variant, `eval_suite` and the deploy that ships it.

While a run or a deploy is going (steps 6 and 7 take up to an hour each), carry on with the rest of the install (step 9 of the quick
start) and come back when the admin reports it done. Say so when you hand the run over.

## 1. Where things stand
Read-only, before asking anything:
- `.kit-admin/evals-$KIT_ENV.md`: an earlier session's decisions. If it exists, show its summary and ask whether to continue from it.
- The suite this environment runs: `yq ".bundles.evals.eval_suite // \"suites/calibrated.yaml\"" config/$KIT_ENV/kit.yaml`.
  Anything other than `suites/calibrated.yaml` means a suite was built before: offer `evals-adjust.md` instead.
- Whether the eval Jobs exist: `databricks jobs list --name cap-harbor-regression -p P -o json | jq 'length > 0'`. If `false`, say the
  suite can be written now and proved once `bundles/evals` is deployed.
- Whether the smoke check passed (install step 7). If it failed, say evals can't run here until that's fixed, and do steps 2 to 5 now:
  the rest waits for the fix.
- `KIT_EVALS` in the values file. With `no`, `bundles/evals` isn't deployed: do steps 2 to 5 (the suite is ready when the admin turns
  the eval layer on), and stop there.

## 2. Explain how the evals work
Print this box, with the current suite's task count for this environment:

> **How the evals work.** A Job runs a suite of coding tasks with Claude Code (Codex evals stay manual-only: on default-image Sandboxes
> the kit replaces the platform's managed Codex config and runs the pinned Codex so the trial uses the environment's published config, while
> tasks with their own `-sandbox` image are unproven), each in a fresh Databricks
> sandbox, through your org's model services and with what you publish to developers (MCP servers, skills, the policy tier). A task is
> a real piece of work, such as fixing a bug or adding a feature, and tests grade it, not a model. Each run does every task 5 times.
> Once you turn the runs on (they ship off), every night and after every change you ship, a gate compares the run with the runs before
> it. It
> flags a drop in the pass rate, a rise in tokens, or a task that always passed now failing. That's how you see whether a change is safe
> to roll out before your developers notice it.
>
> **What's there now.** 10 public Terminal-Bench tasks. They catch a broken harness, model or policy, but they say nothing about your
> code, and public tasks may be in the models' training data.
>
> **What we'll build.** A suite from your own work: tasks made from your merged pull requests (the agent gets the code from before the
> change, and the change's own tests grade it), tasks distilled from user-provided example good/weak sessions (MLflow exports or
> transcript files you hand me—never auto-pulled from `cap_traces`), public tasks matched to your stack, and a task for each MCP server
> or skill your developers rely on. I'll ask six questions, write the tasks, and show you each one. Proving them uses no model tokens.
> Before any paid run (calibration, nightly, or after-change), I'll estimate its cost and wall-clock time from your workspace's usage
> history and `envs/$KIT_ENV/prices.yaml` via `cap_harbor/cost_preview.py` (`evals-reference.md`, "Cost preview")—or show **`unknown`**
> when history or model pricing is missing, never a guessed dollar amount.

Then ask whether to go ahead now or later. "Later" ends this file: the summary says evals use the default suite, and the next session
starts at step 1.

## 3. Interview
One question per reply, in this wording. Before each, look up what you can (read-only) and say what you found. Record every answer in
the decisions file. "I don't know" takes the default; "later" stops the interview, keeps what's answered, and goes to the summary.

1. **Goals and what the agents do.** "What do you want your agents to mostly do, and what are you looking to monitor and improve? For
   example, it could be operational like token efficiency or use case driven like identifying PII better. Roughly how much of the work
   is each one?"
   - Map each goal explicitly:
     - **Use-case goals** (bug fixing, features, refactoring, SQL/data pipelines, PII detection, ops) are measured by fixture-backed
       deterministic tasks; the gate's verdict judges **pass rate only** against the suite profile's `margin` (proposed in step 4).
     - **Operational goals** are **report-only** and never block a rollout: token volume appears on the card's `card.costs_more` (`Costs
       more`) line; `$ per pass` appears in the comparison table (`gate/comparison.md`) when `envs/$KIT_ENV/prices.yaml` prices the
       model (otherwise `unknown`); latency is **not shown on the card**; tool, MCP, and token-budget process summaries appear on the
       report-only `card.process` line when `task.toml` `[metadata]` sets `expected_tools`, `expected_mcp_servers`, or
       `token_budget_p90` (never affects the verdict).
   - Default work mix: the default suite's three work types, equal weights.
2. **Where the work is.** "Which languages and repositories is that work in? For each repository, is it public or private, and may I
   clone it here to make tasks from its merged pull requests—or do you have exported good/weak example session files (MLflow exports or
   transcript files on disk) you want to turn into tasks instead?" Default: none; public sources only. Never auto-pull transcripts from
   `cap_traces`.
3. **How their tests run**, per repository the admin let you clone. Clone it into a scratch folder outside this clone (after the yes in
   question 2), read its README and CI config, and ask: "This looks like the command that runs one test file: `<command>`. Is that right,
   and do the tests run offline on Ubuntu in a few minutes?" Default: what the CI config runs.
4. **Their own components.** Read the published config's `mcp_servers` and `skills` (`config/$KIT_ENV/coding-agent-config.json`), then
   ask: "Your developers get <list>. Which of these, or others, do they rely on most? A task that needs one tells you when a change breaks
   it." Default: none.
5. **The public tasks.** "Keep the 10 public tasks alongside yours? They catch harness breakage your own tasks may not exercise."
   Default: keep.
6. **The budget.** Preview the current suite's cost first (`evals-reference.md`, "Cost preview", running `cost_preview.py` against
   exported `harbor_trial_usage` rows and `envs/$KIT_ENV/prices.yaml`; show `unknown` with the reason when usage history or model
   pricing is missing—never invent a per-task dollar figure), then ask: "What may a night cost? At the current suite size, our cost
   preview is `<median / p75 or unknown>`, and each run after a change costs the same again." Default: keep the current suite size
   until real usage history is available.

When the kit has run in this workspace for a while, offer one more source (after a yes; aggregates only, `evals-reference.md`, "Session
hint"): which tools, MCP servers and skills developers' sessions used in the last 30 days. It suggests work types to ask about; it never
replaces the admin's answer.

## 4. Propose the suite
Show one table, one row per goal / work type the admin named, and recommend a source for each from `evals-reference.md`, "Task sources".
Default `Risk margin` to `0.10` for use-case (pass-rate) goals and `report only` for operational goals (the gate's verdict judges pass
rate only; operational goals never block a rollout):

| Goal → how it's measured | Work type | Weight | Risk margin | Source | Tasks | Needs task images? | Tested in the kit |
|---|---|---|---|---|---|---|---|

Below it, in a few lines: the number of tasks; the median/p75 cost preview per night, per after-change run, and for the one-time
calibration run (`evals-reference.md`, "Cost preview", showing `unknown` and the reason whenever usage history or
`envs/$KIT_ENV/prices.yaml` pricing is absent, never a hard-coded per-task guess) plus any `timeout_risk` warning; the suite planner's
output (`PYTHONPATH=evals/harbor python3 -m cap_harbor.plan_suite --job decide --target-gain 0.05 --margin 0.10 --power 0.80 --k 5`,
or `--job guard|safe|diagnose`) giving `n` and `k` for DECIDE (driven by workload effect-to-noise `theta_W / sigma_d`, with Stage 1
labelled `upper estimate (Stage 1)` and Stage 2 simulated through the installed `gate.py`), GUARD (anchor count and false-alarm
trade-off), SAFE, and DIAGNOSE (never sized for a value decision) — **without `calibration_counts` yet**, run with `--pool WL93` (default)
as a **labelled parametric preview only** (`preview_only` / planning estimate for your first random-sample draw; a binding DECIDE sample size
requires `>= 16` calibrated random tasks plus a value-suite `sample_manifest`, and the planner warns whenever `n * k < ceil(ln(0.025)/ln(1-margin))`,
e.g. `36` at margin `0.10` or `72` at `0.05`, where even an unchanged run cannot read Safe); the
work types nothing fits, which go on the open list instead of into the suite with a weak task; and that a new suite starts a new
baseline, so the gate compares from its second run on. Note that the admin can adjust any pass-rate `Risk margin` (with a non-empty
`margin_rationale`) here, and ask for one yes for the plan.

## 5. Build the tasks and the suite
On the install's branch (or a new `evals-$KIT_ENV` branch after the install), after the yes:
- **From the admin's pull requests:** `evals/harbor/skills/task-from-pr/SKILL.md`, in the scratch clone. Steps 1, 2 and 4 are yours.
  Step 3 runs the repository's tests on this machine: ask first, and run them only in the scratch clone. Step 5 (`harbor lint`) is
  optional. Its step 6 is replaced by step 6 below. Aim for 3 to 5 tasks per repository: recent, human-written, each with tests that the
  change added or changed.
- **From user-provided example sessions:** `evals/harbor/skills/task-from-session/SKILL.md`, `evals/harbor/task-template/from-session/`,
  and, in a source checkout, the optional synthetic example `evals/kit-tests/tasks/examples/pii-detection/`.
  Accept **only** explicit MLflow export files or transcript files provided by the admin—never auto-pull from `cap_traces`, and never use
  LLM judges. Normalize and credential-redact examples via `evals/harbor/cap_harbor/session_intake.py` (storing in UC volume
  `/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions` and table `$KIT_CATALOG.cap_evals.benchmark_examples` (see
  `evals-reference.md`, "Example sessions, generation, and retention"). Distill the sanitized
  goal into `instruction.md`—by hand with the skill, or on Databricks via the on-demand Job `cap-benchmark-generate` (after previewing 1
  generation trial's cost with `--tasks 1 --attempts 1 --n-concurrent 1` and getting a yes; see `evals-reference.md`,
  "Generate a task from stored example sessions"). Put deterministic assertions in `tests/hidden/`
  (reusing `from-pr`'s `verify.sh` + `run_tests.py`), write `solution/solve.sh` (good) and optional `solution/weak.sh` (weak), run the
  advisory public-symbol check (`PYTHONPATH=evals/harbor python3 -m cap_harbor.solvability <task-dir>`), and run the local 3-point proof
  (`python3 evals/harbor/task-template/from-session/tests/prove_three_point.py <task-dir>`: `good = 1`, `weak < 1`, `nop = 0`, all with
  `integrity = 1`) **before** deploying in step 6—any task whose weak fixture passes is rejected until its hidden tests are tightened.
  Set `session_label` (`good`, `bad`, or `partly`) and optional report-only `expected_tools`, `expected_mcp_servers`, and
  `token_budget_p90` in `task.toml` `[metadata]` (never gated).
- **Value suite from a uniform random sample of developer sessions:** every step is a Job run or a Command Center action. Nothing runs on a laptop, and no step downloads or uploads a file: each Job reads and writes its own `/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions/...` paths, and a Job's output shows its numbers. Who can do each step: members of `cap-benchmark-runners-$KIT_ENV` run the Jobs, except `cap-plan-suite` (steps 1 and 9), which workspace admins run until its run permission is added to that group; a reviewer answers the queue; an approver (a direct member of `cap-approvers-<workspace_id>-$KIT_ENV`) approves and applies change sets. Approvers can't read the volumes, so a value suite's files stay with the Jobs.
  1. **Pre-register** (Job `cap-plan-suite`, `run_id` empty, `pool=WL93`, `target_gain=<g>`, `margin=<m>`, `margin_rationale=<why>`, `power=0.80`, `k=5`, `sample_seed=<seed>`, `frame_start=<start>`, `frame_end=<end>`): sizes from the stand-in pool. The run output gives `n`, `k` and `pre_registration_digest` and says `preview_only: true`; the sample size is a stand-in until step 9. Use the same seed and window at steps 1, 2 and 9: the digest covers them, and the value adopt (step 11) refuses a draw made under other values.
  2. **Draw** (Job `cap-session-review`): `mode=value_sample`, `suite_name=<name>`, `value_sample_size=<N>`, `pre_registration_digest=<digest from step 1>`, `value_seed=<seed>` (step 1's `sample_seed`), and explicit UTC `start`/`end` bounds (step 1's `frame_start`/`frame_end`; rolling `--hours` is refused in `value_sample` mode). The population is sessions whose first request is in `[start, end)`, and `end` must be at least 60 minutes in the past, so every such session has reached the view first. The draw is uniform over all eligible USER sessions, reuses existing `offline_testable` labels, spills across overflow queues past the 150-item cap, and is logged to `cap_evals.value_sample_draws`.
  3. **Review** (MLflow Review Queue `session-review`, reviewer): label every queued drawn session's `offline_testable` (`yes`, `no`, or `unsure`). Only a human `yes` counts.
  4. **Export** (Job `cap-session-review`, `mode=value_export`, `suite_name=<name>`, `value_seed=<seed>`, `target_n=<n>`): refuses while any drawn session is unlabelled, and writes `value_exports/<name>/ranked_manifest.json` (the `yes` sessions in rank order, with the attrition counts and the draw's `window_start`/`window_end`).
  5. **Register each `yes` session** in ascending `sample_rank`. Have an approver with access to review records and examples open **Benchmarks → Create from sessions → Pick from workspace**. Select `session_review` for the intended record, using **Manual source table** for older IDs. Have them check the session, turn count, revision and outcome (`good`, `bad` or `partly`), then confirm intake. Keep the generated random example ID or choose an unrelated neutral name. Never copy private session IDs into names, metadata, chat or handoff files. Check registration before using the example ID as `primary_example_id` in step 6. The intake Job uses compute without model calls. Turn 1 can include loaded instructions, developer names, email and memory. For standalone examples that must exclude loaded context, use a reviewed conversation-only export.

     **Migration.** Retire direct `cap-benchmark-intake` runs with a bare `source_session_id`. Pause workspace imports during a rolling upgrade and reconcile outstanding runs. An old client or a changed snapshot requires fresh selection and review in the updated picker or CLI once the app and worker match. Never construct the Job reference yourself or silently import a newer snapshot. See `evals-reference.md` under “Example sessions, generation, and retention”.
  6. **Generate and 3-point prove** (Job `cap-benchmark-generate`, once per example, until `n` tasks have proved): `primary_example_id=<id>`, `example_ids=<id>`, `gen_id=<gen>`, `task_slug=<slug>`, `work_type`, `suite_goal`. Each attempt's outcome (`passed`, `E2_fail`, `proof_fail`, or `gen_fail`) is recorded in the example's own folder, so no outcomes file is needed.
  7. **Adopt as a plain suite** (Job `cap-draft-change`, `action=adopt`, `change_id=adopt-<name>-plain`, `primary_example_id`, `gen_id`, `task_slug`, `suite_name=<name>`, `work_type`, `base_release`, `installed_digest`): drafts a change set with `suite_role` unset, then the approver Plans, Approves and Applies it on **Change sets**. Calibration needs the suite applied.
  8. **Calibrate** (Job `cap-harbor-regression`, `suite=envs/$KIT_ENV/suites/<name>.yaml`, `attempts=5`): about `n × 5` trials. Its run is `job-<run id>`, the run ID step 9 takes.
  9. **Plan on the real counts** (Job `cap-plan-suite`, `run_id=job-<calibration run id>`, `suite_name=<name>`, `sample_manifest_path=/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions/value_exports/<name>/ranked_manifest.json`, `sample_seed=<seed>`, `frame_start=<start>`, `frame_end=<end>` (the same as steps 1 and 2), `target_gain`, `margin`, `margin_rationale`, `power=0.80`, `k=5`, `value_plan_path=/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions/value_plans/<name>/<run>.json`): the plan counts that run's passes the way the gate does, and its output gives the real `n`. A plan file is never overwritten, so give each calibration run its own path. If `n` is above the proved tasks, go back to step 5 at the next `sample_rank`.
  10. **Re-export** (Job `cap-session-review`, as in step 4): now carries each attempt's outcome, so only proved tasks are adopted.
  11. **Re-adopt as a value suite** (Job `cap-draft-change`, as in step 7 with `change_id=adopt-<name>-value`, `value_export_path=<step 10 manifest>`, `value_plan_path=<step 9 plan>`, `overwrite_task=true`, and `installed_digest` as the install record now shows it after step 7's change was applied): drafts a change set with `suite_role: value`, the sample record and the plan fields. The approver then Plans, Approves and Applies it. `overwrite_task=true` is needed because the step 7 task is already in the installed inputs, and the change set's diff shows whether the task changed.
  Drafting an adoption starts the 30-day retention clock on the source sessions in `cap_evals.benchmark_examples` (re-generation needs them before they purge; adopted suite task files are never touched). Offline MCP replay cassettes in `cap_evals.mcp_cassettes` are likewise swept after 30 days by `cap-benchmark-retention`, and replay runs refuse to start on expired cassettes. Only tools declared by the suite owner in `<suite>.profile.yaml`'s `mcp_read_only_tools` (`<service-slug>.<tool>`, plain ASCII identifiers `^[A-Za-z0-9][A-Za-z0-9._-]*$` and `^[A-Za-z0-9_][A-Za-z0-9_-]*$`, max 256 chars, no whitespace/`..`/duplicates) qualify for recording (server-sent `readOnlyHint` annotations are never trusted on their own). Because arguments are redacted and PII-scrubbed before hashing, replay collapses calls that differ only in redacted text (for example, queries differing only by an email address hit the same recording). To re-record, submit a one-time Databricks `python_wheel_task` run of `cap_kit_evals` (`entry_point: run`) running as `cap-eval` with a serverless environment containing the `cap_kit_evals` wheel and `detect-secrets==1.5.0` (the extractor fails closed if `detect-secrets` is absent) and parameters `["evals/harbor/cap_harbor/mcp_extract.py", "--view", "<catalog>.cap_traces.agent_mcp_calls", "--session-id", "<session_id>", "--profile", "@kit/evals/harbor/envs/<env>/suites/<name>.profile.yaml", "--allowed-services", "<service_list>", "--requesters", "<requester_allowlist>", "--cassettes-dir", "/Volumes/<catalog>/cap_evals/mcp_cassettes"]`, update the task's `mcp_cassette_sha256`, and re-run the baseline against the new hash. In this release, no scheduled or on-demand Databricks Job wraps the extractor, so on a deployed install it is run manually via one-time wheel submit as `cap-eval`, and live gateway-span extraction has not yet been exercised end-to-end against live MCP `tools/call` spans. The live-escape check (`escape_rows=0`) has not been validated against live MCP `tools/call` traffic on any workspace. Until the deliberate-escape trial below passes, treat `escape_rows=0` as unverified. The method name the check filters on, `tools/call`, is the spelling the gateway usage table records; the check itself has not been run against such a row. **Required first-use check before a cassette suite's baseline counts toward Approve:** after recording the first cassette, run a scratch task in which the agent makes one deliberate live `tools/call` to a replayed server. Pass condition: the gate reads `live_escape` with `escape_rows` >= 1, and a clean replay run reads `escape_rows=0` (not `na`). Only after that check passes does the suite's first baseline count toward Approve. After `cassette_expired`, existing `harbor_gate_results` rows and their labels remain readable; only re-running the suite needs a fresh cassette. On replay divergence, the 25% absolute unmatched cap (`max_arm_unmatched=0.25`) applies unconditionally without the 5-trial floor, so very small runs (e.g. 3 trials with 1 unmatched call = 33%) intentionally read `divergent` (Incomplete) rather than passing as `ok`. A replay run in which no trial made any MCP call reads `mcp_escape_unchecked` because an empty `agent_mcp_calls` view is indistinguishable from span lag (mixed runs with at least one non-empty trial read clean); `mcp_escape_unchecked` (`escape_rows=na`) means either the gateway request logs or the `agent_mcp_calls` view had not yet caught up (any detected live escape still wins with its exact `escape_rows` count). `installed_digest` is the `inputs_digest` in `.cap-deploy/install.json` (`change.md` reads it there).
- **From a public dataset:** `evals-reference.md`, "Task sources", with the task names listed, not a count, and the version quoted.
- **For an MCP server or skill:** a component task (`evals-reference.md`, "Task sources", last row).
- **The suite file and ~30% hold-out split:** `evals/harbor/suites/<name>.yaml`, with a header comment that says what it measures and
  where its decisions are. When the customer has 6 or more custom tasks, reserve roughly **30%** (at least **2 tasks**, matching the
  gate's minimum for confidence intervals) into a sibling hold-out suite (`evals/harbor/suites/<name>-holdout.yaml`, with its own
  `<name>-holdout.profile.yaml` carrying the same `margin`) kept out of prompt/skill iteration and run only before promotion so the team
  does not overfit to dev tasks.
- **Always generate `<name>.profile.yaml` with `anchors: []`, `margin`, and `margin_rationale`:** beside every new suite, write
  `<name>.profile.yaml` (or pass `--write-profile` to `cap_harbor.plan_suite`) with `anchors: []` (unless explicit regression anchors
  are listed), `work_types` covering every task, an explicit `margin` (from the planner, default `0.10`), and a non-empty
  `margin_rationale`. Explain that without `margin`, candidate runs can read `No breakage` (amber) at best and can never reach `Safe`
  or `Better`, and that omitting `anchors` applies the 2-fail bar to every task on 15+ trial baselines.

**Review every task with the admin before it counts.** For each one, print its instruction in full and one line on what its tests
check, then ask the admin to confirm it reads like their developers' work. Apply the checklist in `evals-reference.md`, "Review", and
show anything that fails it. Don't edit a task you didn't write in this session (the admin's existing tasks are theirs): report what
the review found, propose the change, and let the admin decide; unattended, list it in the decisions file. Run the static checks. Commit after a yes.

Done when: the suite file lists every task picked, every task's review is done, and the static checks pass.

## 6. Ship the files, then prove every task
The Jobs get new suites and tasks only through a `bundles/evals` deploy (`SKILL.md` rule 5). With `KIT_CI=github`, open the pull request
after an OK; the merge deploys. With `KIT_CI=none`, hand over the two-part deploy (validate and plan, then deploy) with its commands.

Then, after a yes (no model tokens), start the oracle and nop runs yourself as the admin's profile (`evals-reference.md`, "Prove")—for
both `<name>.yaml` and `<name>-holdout.yaml` if a hold-out split exists (oracle/nop spend zero model tokens and do not leak hold-out
behavior)—and tell the admin when they'll be done (about the suite's largest task build plus a few minutes per task). When the Databricks
runs finish, check once (not in a loop), show the table of tasks with their oracle and nop rewards, and fix or drop every task that isn't
oracle 1 and nop 0, saying which and why. A task with no row didn't run: read its failure before retrying. Record the results in the
decisions file and in each task's README.

## 7. Calibrate, then finalize the profile
Run the preview (`evals-reference.md`, "Cost preview") to show the calibration run's median/p75 cost and wall-clock preview (or
**`unknown`** with the reason when usage history or `envs/$KIT_ENV/prices.yaml` pricing is missing, never a guessed dollar figure), and note that about a third of
public trials land in the integrity review queue. After a yes, start the Claude Code Job with a real agent (`evals-reference.md`,
"Calibrate"). Then show the table of passes, tokens, minutes, and session-label alignment per task (`0/k` on a `good`-session task flags
possible under-specification or missing context; `k/k` on a `bad`-session task flags an anchor already solved when stated cleanly;
`1..k-1` gives discrimination headroom), and propose the cut: keep tasks that pass 1 to 4 times in 5 on at least one harness (they show
change both ways), 2 or 3 cheap anchors that pass every time, and tasks no harness passes only if the admin wants a target to grow into.
Drop tasks whose trials were often not valid, whose input tokens vary far more than the others' (`input_cv` well above the rest), or that
take far more tokens or minutes than the others. Keep the suite's minutes inside the timeout (`evals-reference.md`, "Calibrate"). Ask,
then write the kept set back to the suite, update the ~30% hold-out split if applicable, and finalize `<name>.profile.yaml`
(`evals-reference.md`, "The profile") with `work_types`, `anchors`, and an explicit `margin` (default `0.10`, validated with
`gate.load_profile()`). Static checks, commit.

## 8. Make it the environment's suite
Say again that this starts a new baseline. After a yes, set `eval_suite: "suites/<name>.yaml"` under `bundles.evals` in the environment's
`kit.yaml`, commit, and ship it as in step 6. Done when both Jobs' `suite` parameter defaults to the new suite
(`evals-reference.md`, "Wired"). Then offer to turn on the nightly run and the after-change run, with the cost per night from step 4
(`change.md`, "the nightly run and the after-change run"). Off is a fine answer; say what it means: no verdicts until someone starts a run.

## 9. Hand over
Write the decisions file (`evals-reference.md`, "The decisions file") and print, in the reply:
- the suite: its work types, weights and tasks, and what each work type rests on (own tasks, a public dataset, or untested);
- the oracle, nop and calibration results;
- what the gate can detect now, and the cost per night;
- whether the runs are on, and how to turn them on or off;
- the open list (work types with no tasks, repositories not cloned, anything deferred);
- for later changes: `evals-adjust.md`;
- the **Defaulted** table, last.
