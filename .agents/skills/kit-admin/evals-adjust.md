# Adjust the evals, and explain a verdict

Each change below follows the recipe shape in `change.md` ("The recipe shape"):
- an **Edit** half that reads the repository;
- a **Ship** half that reads the workspace against the change's recorded commit (`.kit-admin/change-<name>.sha`);
- a **Check**.

Every recipe also says what happens to the baseline. Say that before the edit, because it decides how soon the gate can judge again.

**Before any change:** read `.kit-admin/evals-$KIT_ENV.md`, find the environment's suite (`evals.md`, step 1), and show the latest
verdicts ("Explain a verdict", below). Record the decision in the decisions file afterwards.

**The Ship half for every recipe** is a `bundles/evals` deploy: the Jobs run the wheel that deploy builds from the repository
(`evals/harbor/build_wheel.py`) and uploads to the `evals_code` volume.
- With `KIT_CI=github` it's the merge.
- With `KIT_CI=none` it's two handoffs (`SKILL.md` rule 5), with the commands in the reply.

Done when: `true` once the eval Job's wheel is the one the recorded commit builds. The build is deterministic and its version carries a
hash of the files it holds, so the same commit gives the same file name on any machine. Run it in your own shell. It isn't read-only:
it builds in a temporary git worktree of the clone and removes it again, so say so before the first run (the kit's own `dev` target
adds `--kit-tests` to the build):
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
sha=$(cat .kit-admin/change-<name>.sha)
d=$(mktemp -d) && git worktree add -q --detach "$d" "$sha" && python3 "$d/evals/harbor/build_wheel.py" --repo "$d" --out "$d/dist" >/dev/null && want=$(basename "$d"/dist/*.whl); git worktree remove --force "$d"
JOB=$(databricks jobs list --name cap-harbor-regression -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id')
have=$(databricks jobs get "$JOB" -p "$KIT_PROFILE" -o json | jq -r '[.settings.environments[].spec.dependencies[]? | select(test("cap_kit_evals"))][0] | split("/") | last')
echo "the Job runs the commit's wheel: $([ -n "$want" ] && [ "$want" = "$have" ] && echo true || echo false)"
```
A later deploy of another change makes this `false` too: then the commit's change is live only if that deploy included it
(`git merge-base --is-ancestor "$sha" <deployed commit>`).

## Recipe: weights, work types, anchors or thresholds (keeps the baseline)
- **Edit:** the suite's profile (the format is in the playbook's "Weigh work types" bullet).
  - **Weights:** relative, any positive numbers. Ask what the work is now, not what it was.
  - **Work types:** every task must stay matched, or it counts as `unassigned` with weight 1.
  - **Anchors:** cheap tasks that passed 5 of 5 on Claude Code (Codex evals are paused). Read their recent record first:
    ```bash
    sql "SELECT task_name, harness, count_if(reward >= 1) AS passes, count(*) AS trials FROM $KIT_CATALOG.cap_evals.harbor_trials
      WHERE suite = 'suites/<suite>.yaml' AND variant IS NULL AND reward_valid AND started_at >= current_date() - 14 GROUP BY ALL ORDER BY passes / trials, task_name"
    ```
  - **Thresholds:** `max_context_increase` and `max_initial_context_increase`. A lower bar flags more runs for the admin to read; a higher
    one lets a costlier harness through. Say which.

  Run the static checks and the profile check (`evals-reference.md`, "The profile"). Done when: the profile check prints `true` and `yq` shows the admin's values.
- **Ship:** above. A profile changes no task, so the suite digest and its baselines stay.
- **Check:** the next gated run's row shows the new work types (`work_types` in "Explain a verdict").

## Recipe: add tasks, or retire some (a new baseline)
- **Say first:** the suite's digest changes, so the next run is `no_baseline`, and the gate compares again from the run after it. If the
  admin wants the old and new sets compared before switching, run both on the same night: the old suite as the environment's default,
  the new one by hand with a `variant` (`evals-reference.md`, "Calibrate").
- **Edit:**
  - **To add:** follow `evals.md` steps 4 and 5 for the new tasks, and map each one in the profile.
  - **To retire:** take the task out of the suite and the profile, and say why in the decisions file. Common reasons:
    - it no longer looks like the organization's work;
    - it's always passed or always failed on Claude Code for weeks;
    - its oracle broke (an upstream change).
  - Done when: the static checks and the profile check pass.
- **Ship:** above, then prove every added task: `evals-reference.md`, "Prove", oracle 1 and nop 0. Done when: both runs show it.
- **Check:** the "Prove" queries in `evals-reference.md` for the new tasks.

## Recipe: recalibrate
When the models or harnesses have moved enough that tasks have drifted. Typical signs:
- the headroom tasks now pass every time on both;
- the anchors fail now and then;
- the MDE in the verdicts has grown.

Run `evals.md` step 7 again with a new variant date and `n_concurrent` 8, and show the old and new tables side by side. Keeping the same tasks with a
new profile keeps the baseline; changing the task set is the recipe above.

## Recipe: switch an environment's suite
`evals.md` step 8: set `eval_suite` under `bundles.evals` in the environment's `kit.yaml`, or remove it to go back to `suites/calibrated.yaml`. A
new baseline. Staging first, then production, as `change.md` orders every change.

## Recipe: when and how often they run
- The nightly schedule and the after-change run are in `change.md` ("the nightly run and the after-change run"). Hand over to
  that recipe.
- **Attempts:** keep 5 (`evals-reference.md`, rule 4). Every environment uses the same Job default (`attempts` in
  `bundles/evals/resources/jobs.yml`), so changing it there changes every environment. Fit a budget by the number of tasks instead.
- **Which model each Job evaluates:** the Jobs' `model` default is an org service. Evaluating another service is a run with the `model`
  parameter and a `variant` (playbook section 6), not a change to the nightly run.

## Accept an intended change (the admin's step)
A flagged run stays out of later baselines. After an intended change, such as a new MCP server that makes every session's context larger,
every later run would be flagged against the runs before it, every night, until a run is accepted.
- **Once the admin has decided the change is worth it:** the run goes into `evals/harbor/envs/$KIT_ENV/accepted.yaml`, the environment's
  release, by pull request.
  - **First check the run.** A wrong entry stops every gated run in the environment, named ones included, until the file is fixed. From "Explain a verdict", confirm the run
    isn't `incomplete` and has no hack trial (`card.broken` names none). Copy its `run_id` from `harbor_gate_results`, never by hand.
  - Draft the entry for the admin, with that `run_id`:
    `- {run_id: job-<run id>, accepted_on: "<today>", by: <admin>, reason: "<why the change is worth it>"}`. Add it at the end of the
    list; the file lists entries oldest first.
  - The admin reviews and merges it. `by` is informational: the pull request's reviewer is the approver.
  - Don't merge it yourself.
- **Say:**
  - It applies once the eval wheel that holds it deploys (the Ship half above), not at merge. From then on, runs are judged against it,
    task by task.
  - Its row in `harbor_gate_results` still reads `regression` (the table is append-only). The dashboard keeps showing it as one, and the
    daily alert reported it on the day it ran.
  - A run judged incomplete, with a hack trial, or with a `run_id` that has no trials can't be accepted: the gate stops on it, every
    night, until the entry is fixed.
- **Without git** (a workspace-mode install), there's no way yet to get the file into the eval wheel. Kit change sets will carry it.
  Until then the gate uses the rolling rule, and an intended change keeps being flagged. Say so.
- **Check:** after the deploy, the next gated run's `labels['card.baseline']` names the run.

## Regrading after a verifier fix
Not offered yet. Harbor can regrade earlier trials (`source_jobs` in its job config), but the kit hasn't tried it on Databricks. After a
verifier fix, run the suite again; the fixed task's checksum changes, so the suite starts a new baseline.

## Explain a verdict
Read-only. The latest gate row per harness for the environment's suite:
```bash
sql "SELECT harness, run_id, gated_at, trigger, change_ref, verdict, labels['card.verdict'] AS rung, labels, reasons, pass_at_1, baseline_pass_at_1, ci_low, ci_high, mde,
  context_ratio, initial_context_ratio, stable_tasks_broken, valid_trials, excluded_trials, mlflow_run_id
  FROM $KIT_CATALOG.cap_evals.harbor_gate_results WHERE suite = 'suites/<suite>.yaml' AND variant IS NULL
  QUALIFY row_number() OVER (PARTITION BY harness ORDER BY gated_at DESC) = 1"
```
Then, per work type, from the same row: `from_json(work_types, 'MAP<STRING, STRUCT<weight: DOUBLE, tasks: ARRAY<STRING>, pass_at_1:
DOUBLE, baseline_pass_at_1: DOUBLE, delta: DOUBLE, ci_low: DOUBLE, ci_high: DOUBLE, mde: DOUBLE, context_ratio: DOUBLE, context_ci_low:
DOUBLE, context_ci_high: DOUBLE, initial_context_ratio: DOUBLE>>')`. The column is empty when the suite has no profile. A work type
missing from the candidate or the baseline has only the fields it could compute. Explain it in this order:
1. **The rung (`labels['card.verdict']`) and its reasons**, in plain words, then the card's other lines: `card.broken`, `card.worse`,
   `card.costs_more`, `card.tested` and `card.margin`.
   - `broken` and `worse` (`regression`) stop a rollout.
   - `safe` lets it go on; `improvement` is Safe and Better.
   - `inconclusive` and `no_breakage` (both `no_detectable_change`) aren't a pass: quality wasn't shown. With no `margin` in the suite's profile, Safe can't be reached; say so.
   - `no_baseline` means there was nothing to compare (a new suite or slot); `incomplete` means it measured too little to judge (under 80% of the planned trials valid, nothing shared with its baseline, or a named baseline that is incomplete or has a confirmed or uncleared hack): read why and run or repair it again. The gate is advisory.
2. **What it could see:** the MDE. "No detectable change" with an MDE of 17 points means a drop smaller than that could still be there.
3. **What changed:** for a candidate arm (`labels['comparison']` set, `labels['arm']` not `current`), the baseline is its own run's
   first arm: the same suite, harness, effort and Harbor version, the same night. It differs in what the arm changes (model, skills, MCP
   servers or policy; compare the two arms' rows in `harbor_trials`); sandbox resources and image digest aren't compared yet. Show the
   run's comparison table (`gate/comparison.md`). Otherwise `card.baseline` says what the run was compared with: the release
   (`accepted.yaml`), named runs, or the rolling last 3, which can't show a slow decline. `card.new_tasks` lists tasks with no baseline
   yet (added, or a changed checksum), `card.segment` a changed effort or Harbor version, and `card.unfiled_change` what an as-shipped
   run changed against the release. For a run started after a change, `change_ref` is the trigger's run. Compare the run's `kit_commit`,
   `policy_digest`, `harness_version`, `skills` and `mcp_servers` in `harbor_trials` with the baseline runs' (`baseline_run_ids`).
4. **Per work type:** which kind of work moved, with the warning that one work type's interval is wide (few tasks each), so it's reported,
   not judged.
5. **Tokens:** `context_ratio` (input tokens per trial against the baseline) and `initial_context_ratio` (what the harness sends before
   the task). A rise with pass@1 up is a trade-off for the admin, not a regression.
6. **What to do next:** read the failed trials' transcripts on the eval dashboard; accept the change (above); or hold the rollout. Never
   print trial transcripts here: point to the dashboard and the run's files.
