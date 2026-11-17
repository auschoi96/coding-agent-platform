---
name: kit-evals
description: Build, adjust and explain the coding-agent platform kit's evals for an organization's own use case, on behalf of a workspace
  admin. Use when an admin asks to make evals for what their coding agents do; to add eval tasks from their merged pull requests, a
  public benchmark, or their own MCP servers and skills; to weigh work types or change the gate's thresholds and anchors; to add, retire
  or recalibrate tasks; to change which suite the nightly and after-change runs use; or to explain a verdict by work type. Interviews the
  admin, picks task sources, writes the suite and its profile, and prepares the runs that prove and calibrate them.
---

# Build and tune the kit's evals for your organization

The kit's evals tell the admin whether a harness change (a policy, a model, an MCP server, a skill, a client version) is safe to roll
out, measured on the work their organization cares about. Once the admin has turned them on (they ship paused), both eval Jobs run a **suite** every night and after every applied change, and
an advisory **gate** compares each run with the runs before it. The default suite is 10 public Terminal-Bench tasks
(`evals/harbor/suites/calibrated.yaml`). It measures the harness in general, not the organization's own work. This skill builds and
tunes the admin's own: which tasks, from where, how much each kind of work counts, and how sure the gate must be before it flags a run.

The evals are for the admin's rollout decisions only. Don't publish this skill to developers: it stays out of `skills/` and the
coding-agent config.

**Follow `kit-admin`'s working rules.** Read these sections of `.agents/skills/kit-admin/SKILL.md` before the first step, and apply them
here unchanged:
- "The loop";
- "Answers given up front, and unattended runs";
- "Ask, don't assume";
- "Ground rules", where profiles, who runs what, secrets, the repository as source of truth, bundles only as `cap-ci`, staying on task and
  nothing optional unasked all apply;
- "Handing a step to the admin";
- "Output folder";
- "The values file".

This file adds only what is specific to evals. Work from the root of the admin's clone. Read `docs/customer-tasks.md` and the
playbook's eval sections (`docs/admin-playbook.md`, "Nightly canary, and runs after a change" through "Accept an intended change") before
the first change.

## Pick the workflow
| The admin wants to | Read |
|---|---|
| Make evals for what their coding agents do, from nothing or on top of the default suite | `build.md` |
| Change weights, work types, anchors or thresholds; add, retire or recalibrate tasks; switch an environment's suite; accept an intended change; read a verdict | `adjust.md` |

## What the pieces are
- **A suite** is a Harbor job config under `evals/harbor/suites/`. It can hold `datasets:` (a registry dataset, filtered with `task_names`)
  and `tasks:` (task folders in the repository, `path:` relative to `evals/harbor`), or both. Its **digest** is a hash of its tasks'
  checksums. The gate compares a run only with earlier runs of the same digest, harness, model, effort and variant (the **slot**), so
  adding, removing or editing a task starts a new baseline.
- **A profile** is `<suite>.profile.yaml` beside the suite, and it is data only. It holds:
  - work types, each with a weight and task-name patterns (fnmatch; the first match wins);
  - optional `anchors`;
  - optional thresholds `max_context_increase` and `max_initial_context_increase`.

  The gate weighs pass@1 and the token ratios by work type and reports each work type's numbers, but doesn't judge them one by one. A
  profile changes no task, so editing it keeps the baselines. The playbook's "Weigh work types" bullet has the format.
- **The gate** is advisory. It flags a regression when any of these holds:
  - pass@1's 95% interval is below zero;
  - a stable task breaks (an anchor on 2 failed trials of 5; any other task that always passed, only when every trial fails);
  - input tokens per trial rise past `max_context_increase` across the whole interval;
  - the initial context rises past `max_initial_context_increase`.

  A token rise doesn't count while pass@1 rose. Every verdict reports its minimum detectable effect (MDE). With about 10 tasks the gate sees
  only drops of 16 to 19 points; 20 or more tasks see smaller ones.
- **The run that proves a task:** the oracle (the reference solution) must score 1 and nop (does nothing) must score 0, on Databricks,
  before a task counts. Neither spends model tokens.
- **Calibration** is real agents, 5 attempts per task per harness, under a `variant` so it never becomes the shipped baseline. It keeps
  tasks with room to move and drops flaky or costly ones.

## Rules for evals
1. **Deterministic verifiers only.** Every task is graded by tests or a script that gives the same score for the same work. No LLM
   judges or rubric grading: the kit has none, by decision. If something can't be checked that way, say so and leave it out.
2. **A task counts only after its oracle scores 1 and nop scores 0 on Databricks.** Fix or drop the ones that don't.
3. **Say up front what starts a new baseline:** a new suite, or a task added, removed or changed. The first run of a new digest is
   `no_baseline`; from the second on the gate compares with up to 3 earlier runs. A profile change keeps the baseline.
4. **Say what it costs and how long it takes before every run with a real agent.**
   - **Cost:** the default suite's trials cost about $0.09 per Claude Code trial and $0.18 per Codex trial at list price, so about $13.50
     a night for its 10 tasks on both Jobs (`docs/evidence/m15-calibration.md`, "Cost and time").
   - **The admin's own tasks:** estimate their cost from their tokens against the default suite's (about 126k input and 4k output per
     Claude Code trial, 147k and 4k per Codex trial). Don't use the usage view's per-trial dollars: `est_list_cost` splits each day's bill
     by total tokens, so for one run or task it can be off up to about five times in either direction.
   - **Size:** a full nightly run is tasks × 5 attempts per Job. Keep the 5 attempts: the stable-task rule and pass@k need repeats. Fit
     a budget by the number of tasks.
   - **Time:** each Job's Harbor task has a 2-hour timeout, and queue time counts against it (gap 57). A run takes about the sum of its
     tasks' trial minutes × attempts ÷ `n_concurrent` (the Job's default is 4), plus about 10 minutes. The default suite takes 45 to 50
     minutes on Claude Code and 42 to 45 on Codex. Keep a suite well inside the timeout.
5. **Images.** A Sandbox replays a task's Dockerfile onto Ubuntu 24.04 unless the task sets `[environment] docker_image`. That is faithful only for a single-stage `FROM ubuntu:24.04`
   Dockerfile with no long-running service and no nested containers. Any other task needs a prebuilt image with a `-sandbox` copy in the
   admin's registry (quickstart step 7). Registry versions can't be deleted, so that path needs the admin's yes per image. A suite that
   replays sets `environment: force_build: true`, as `calibrated.yaml` does. That makes every task in the suite replay, so don't mix in
   tasks that need their image.
6. **Calibration and candidate runs carry a `variant`** (`calibration-<suite>-<date>`, or the candidate's name), so they get their own
   gate slot and never become the as-shipped baseline.
7. **Private code stays private.** A task from a private repository carries a snapshot of the source or needs an image of it
   (`docs/customer-tasks.md`, "Private repositories"): keep the eval repository as private as the source. Never put a credential in a task.
8. **Aggregates only from developers' sessions.** You may count tools, MCP calls and skills in `cap_obs.agent_sessions`. Never read or
   print prompts, replies or tool inputs (`cap_traces.agent_turns`).
9. **Public tasks may be in the models' training data.** Say so when a work type rests on a public dataset alone. The admin's own history
   doesn't have this problem.
10. **Local Harbor checks are optional** (kit-admin rule 11): `harbor lint` and the suite's `--dry-run` need Python 3.12 and Harbor at
    the Jobs' pin (playbook, "Nightly canary, and runs after a change"). Offer them; install nothing without a yes. Without them, the
    Job's own start checks the suite and its profile before any trial runs.

## Who runs what, for evals
- **You, without asking:** read the suites, profiles, tasks and the eval tables with SQL `SELECT`. That includes `harbor_trials`,
  `harbor_gate_results`, `harbor_trial_usage`, and the aggregates in rule 8.
- **You, after a yes:** write suite, profile and task files; set `eval_suite` in the environment's `bundles/evals` target; start eval
  Job runs as the admin's profile (`databricks jobs run-now`; the Jobs run as `cap-eval`). Say what each run costs first.
- **The admin:**
  - deploy `bundles/evals`, so the Jobs get the new files (a two-part handoff, kit-admin rule 7);
  - push task images (quickstart step 7);
  - set `gate.accepted` on an MLflow run (`adjust.md`).

A suite or profile reaches the Jobs only through a `bundles/evals` deploy, which syncs `evals/harbor`. So every run of a new or changed
suite waits for that deploy. With `KIT_CI=github` the deploy is the merge; with `KIT_CI=none` it's the admin's handoff.

## The decisions file
Keep the interview answers, the sources picked per work type, the oracle, nop and calibration results, and the profile's reasoning in
`.kit-admin/evals-$KIT_ENV.md`. Read it first when it exists: a later session adjusts from it rather than asking again. It ends with
the **Defaulted** table, like a handoff. The suite and profile themselves are versioned files: the decisions file explains them, and it
holds no secrets and no session contents.

## Static checks after an edit
Run kit-admin's static checks (`install.md`, "Static checks"). Then check the profile, if the admin's machine has Python 3.10 or newer
with PyYAML; otherwise say so and rely on the Job's start check:
```bash
python3 -c 'import sys; from pathlib import Path; sys.path.insert(0, "evals/harbor"); import gate; gate.load_profile(Path(sys.argv[1])); print("true")' \
  evals/harbor/suites/<suite>.profile.yaml
```
It prints `true`, or the profile's first error. It doesn't check that every task matches a work type: the gate names unmatched tasks
(`unassigned`, weight 1) in the first run's reasons, so read them.
