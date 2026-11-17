# Build evals for what the organization's coding agents do

From the interview to a proved, calibrated suite that the nightly and after-change runs use. Every step runs kit-admin's loop. In an
unattended run, the written request is the yes for the repository edits only. Every run on Databricks and every deploy goes into the
handoff, waiting for the admin's yes.

## 0. Where things stand (Done when)
Read-only, before asking anything:
- `.kit-admin/evals-$KIT_ENV.md`: an earlier session's decisions. If it exists, show its summary and ask whether to continue from it.
- The suite this environment runs: `yq ".targets.$KIT_ENV.variables.eval_suite // \"suites/calibrated.yaml\"" bundles/evals/databricks.yml`.
  A suite other than `suites/calibrated.yaml` means one was built before: this is an adjustment (`adjust.md`).
- Whether the eval Jobs exist: `databricks jobs list --name cap-harbor-regression -p P -o json | jq 'length > 0'`. If `false`, the eval
  layer isn't deployed: say the suite can be written now, but nothing can run until `bundles/evals` is deployed (kit-admin `install.md`, step 5).
- The latest verdicts for this suite (`adjust.md`, "Explain a verdict"), if there are any: they show what the current suite can detect.

## 1. Interview
One topic at a time, as menus with a recommended default and "later". Map answers already given in the request and ask only what's missing.
Record every answer in the decisions file.

| Topic | Ask | Default if they don't know |
|---|---|---|
| Work types | What their coding agents mostly do. Menu: bug fixes; feature work; refactors; data and SQL; infrastructure and scripts; work that uses their own MCP servers or skills; other (they name it). Then, for each one picked, roughly how much of the work it is (a share, or high/medium/low). | the default suite's three work types, equal weights |
| Languages and repositories | Per work type: the languages, and the repositories that hold that work. For each repository: public or private, the command that runs one test file, and whether the tests run offline on Ubuntu 24.04 in a few minutes. | none: the public sources below only |
| What to keep | The default suite measures the harness on general terminal work. Menu: keep its tasks in the new suite alongside the admin's own (recommended: it catches harness breakage the admin's tasks may not exercise); replace it; later. | keep |
| Budget | What a night may cost, for both Jobs together; each run after a change costs the same again. The suite size follows from it (rule 4 in `SKILL.md`). | about the default suite's, $6.40 a night |
| Calibration | Whether to calibrate. Candidates run with real agents, 5 attempts per harness; say its cost from rule 4 before asking. | yes, once the tasks are proved |
| Optional hint from real sessions | Offer, don't run unasked: which tools, MCP servers and skills developers' sessions used in the last 30 days, aggregates only (rule 8). | skip |

The hint, after a yes (it reads counts and tool names, no session contents):
```bash
sql() { databricks api post /api/2.0/sql/statements -p P -o json --json "$(jq -n --arg w "$EVAL_WH" --arg s "$1" \
  '{warehouse_id: $w, statement: $s, wait_timeout: "30s"}')" | jq -c '.result.data_array'; }
EVAL_WH=$(databricks warehouses list -p P -o json | jq -r '.[] | select(.name == "cap-evals") | .id')
sql "SELECT coding_agent, count(*) AS sessions, sum(mcp_calls) AS mcp_calls FROM $KIT_CATALOG.cap_obs.agent_sessions WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY ALL"
sql "SELECT t AS tool, count(*) AS sessions FROM $KIT_CATALOG.cap_obs.agent_sessions LATERAL VIEW explode(tools) x AS t WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY t ORDER BY sessions DESC LIMIT 20"
sql "SELECT s AS skill, count(*) AS sessions FROM $KIT_CATALOG.cap_obs.agent_sessions LATERAL VIEW explode(skills) x AS s WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY s ORDER BY sessions DESC LIMIT 20"
```
It suggests work types to ask about (heavy MCP use: a component task for that server). It doesn't replace the admin's answer.

## 2. Pick a source per work type
Show this table, filtered to the work types picked, and recommend one source each. "Tested" means the kit has run the source on
Databricks with the oracle and nop, or with real agents.

| Source | Fits | Needs task images? | Tested in the kit |
|---|---|---|---|
| The default suite's tasks (Terminal-Bench 2.0, `suites/calibrated.yaml`) | general terminal and coding work | no | yes, calibrated on both harnesses (`docs/evidence/m15-calibration.md`) |
| The admin's merged pull requests (`evals/harbor/skills/task-from-pr/SKILL.md`) | bug fixes; feature work and refactors whose pull request adds or changes tests | public repository: no; private: a snapshot in the task, or an image (`docs/customer-tasks.md`) | yes for Python bug fixes (21 stand-in tasks from a public repository); feature, refactor and non-Python tasks untested |
| Other Terminal-Bench 2.0 tasks (`terminal-bench@2.0`, 89 tasks) | as the default suite | 35 replay; the rest need images | the 35 that replay ran once each on both harnesses |
| `swe-gen-js@1.0` (1,000 JavaScript and TypeScript bug fixes from 30 repositories) | bug fixes in JavaScript or TypeScript. Each task clones the upstream repository at build time and removes its history; it sets no `source_repo`, so the integrity scan can't flag a fetch of the upstream fix, and its verifier runs in the agent's sandbox | the 12 tasks sampled are `FROM ubuntu:24.04`; of 5 tried, 3 built and passed oracle 1, nop 0, and 2 failed at `yarn install` in the replay (Corepack's download prompt). Prove each picked task | 5 tasks, oracle and nop (`docs/evidence/m15-kit-evals.md`) |
| `featurebench@1.0`, `featurebench-lite@1.0` (Python feature work) | feature work in Python | yes, one prebuilt image per task; `featurebench-lite` isn't pinned to a commit, so its tasks can change | no |
| `swebench_multilingual@1.0` (300 bug fixes in 9 languages) | bug fixes in Java, Go, Rust, C/C++, PHP, Ruby and others | yes, one prebuilt image per task | no |
| `aider-polyglot@1.0` (225 exercises in 6 languages) | small code edits in several languages | its base is Ubuntu 22.04 (`buildpack-deps:jammy`), so replaying it onto 24.04 may not be faithful | no |
| `spider2-dbt`, `bird-bench` (SQL), `dabstep` (data analysis), `spreadsheetbench-verified` | data and SQL work | not checked: read a few tasks' Dockerfiles first | no |
| Component tasks for the admin's MCP servers and skills (the pattern of `suites/components/release-notes.yaml` and `mcp-sql.yaml`) | work that uses one of them | no, if written on `ubuntu:24.04` | yes, both patterns |

Datasets come from Harbor's registry at the Jobs' pin (`registry.json` in `harbor-framework/harbor@c23909f`).
- **Check every picked registry task before you offer it.** Read its `task.toml` and `environment/Dockerfile`, read-only, at the
  registry's `git_url`, `git_commit_id` and `path`. Rule 5 in `SKILL.md` decides whether the task replays.
- **Keep untested sources marked.** Run them through step 4 before they count: an untested source gets "untested" next to it in the
  handoff.
- **Work types nothing fits.** If nothing above fits a work type, say so: it goes in the decisions file as a gap, not into the suite with
  a weak task.

## 3. Write the tasks and the suite
- **From the admin's pull requests:** follow `evals/harbor/skills/task-from-pr/SKILL.md` in a scratch clone of their repository. It writes
  one task per pull request under `evals/harbor/tasks/<repo>/pr-<number>/` and records its `kind` (`bug-fix`, `feature` or `refactor`)
  in `task.toml`'s `[metadata]`, which step 5 maps to work types.

  For a language other than Python, follow that skill's "Another language than Python" bullet: the runtime and test command, and the
  language's test files and test-runner configuration in the integrity check. Say that the eval Jobs' quality task lints Python only.
- **From a registry dataset:** list the tasks by name, not by `n_tasks`, so the suite stays the same set:
  ```yaml
  datasets:
    - name: swe-gen-js
      version: "1.0"
      task_names: [jquense__yup-2306, reduxjs__redux-toolkit-1954]
  ```
- **For an MCP server or skill:**
  - Write a task folder like `evals/harbor/tasks/components/release-notes/`: an instruction the component helps with, and a verifier that
    checks the output deterministically.
  - It's measured with the Job parameters `skills=` or `mcp_servers=` and a `variant` (playbook section 6). In the nightly suite it runs
    with whatever the published config gives every trial.
- **The suite file:** `evals/harbor/suites/<name>.yaml`, with a header comment saying what it measures and where its decisions are. Put
  the default suite's dataset entry in it if the admin kept those tasks, copied from `suites/calibrated.yaml`. Add `environment:
  force_build: true` when its tasks replay (rule 5). Put `tasks:` entries (`path: tasks/<repo>/pr-<number>`) alongside `datasets:`.
- Run the static checks.

Done when: `true` once the suite file lists every task picked and the static checks pass.

## 4. Prove every task (oracle 1, nop 0)
The suite must be deployed first (`SKILL.md`, "Who runs what, for evals"). Then, after a yes (no model tokens), start both runs for one
Job, named in the handoff:
```bash
JOB=$(databricks jobs list --name cap-harbor-regression -p P -o json | jq -r '.[0].job_id')
for a in oracle nop; do
  databricks jobs run-now -p P --no-wait --json "$(jq -n --argjson j "$JOB" --arg s "suites/<name>.yaml" --arg a "$a" \
    '{job_id: $j, job_parameters: {suite: $s, agent: $a, attempts: "1"}}')" | jq -r .run_id
done
```
Each run's ID is `job-<run id>` in the tables. After the runs finish (check once with `databricks jobs get-run <run id> -p P`, not in a loop):
```bash
sql "SELECT task_name, max(reward) AS reward, max(failure_cause) AS failure FROM $KIT_CATALOG.cap_evals.harbor_trials WHERE run_id = 'job-<run id>' GROUP BY ALL ORDER BY task_name"
```
Check: `true` when every task scores 1 for oracle and 0 for nop. A task with no row, or a `sandbox_failed` failure, didn't run: read
its failure before retrying. A task that fails either check measures nothing: fix it or drop it, and say which and why. Record the
results in the decisions file and in each pull-request task's README.

## 5. Calibrate (after a yes, with its cost)
Run both Jobs with a real agent on the candidate suite, 5 attempts. The variant gives the runs their own gate slot (rule 6):
```bash
for j in cap-harbor-regression cap-harbor-codex; do
  id=$(databricks jobs list --name "$j" -p P -o json | jq -r '.[0].job_id')
  databricks jobs run-now -p P --no-wait --json "$(jq -n --argjson j "$id" --arg s "suites/<name>.yaml" --arg v "calibration-<name>-$(date +%Y%m%d)" \
    '{job_id: $j, job_parameters: {suite: $s, variant: $v}}')" | jq -r .run_id
done
```
Then read passes, tokens and cost per task and harness. The usage view's cost is a lower bound and lands about 25 minutes after the last trial:
```bash
sql "SELECT task_name, harness, count_if(reward >= 1) AS passes, count(*) AS trials, round(avg(input_tokens)) AS mean_input,
  round(stddev(input_tokens) / avg(input_tokens), 2) AS input_cv, round(avg(est_list_cost), 4) AS cost_per_trial
  FROM $KIT_CATALOG.cap_evals.harbor_trial_usage WHERE run_id IN ('job-<claude run>', 'job-<codex run>') AND reward_valid
  GROUP BY ALL ORDER BY task_name, harness"
```
Keep, as `docs/evidence/m15-calibration.md` did:
- **headroom tasks:** 1 to 4 passes of 5 on at least one harness. They show change in both directions;
- **2 or 3 anchors:** cheap tasks that passed 5 of 5 on both harnesses. A break there is a clear signal;
- **tasks no harness passes:** only if the admin wants a target to grow into. They can show only improvement.

Drop tasks whose trials were often not valid, whose input tokens vary a lot between trials (CV well above the rest), or that cost far
more than the others. Show the table and the proposed cut, and ask. Write the kept set back to the suite (it becomes a new digest).

## 6. Write the profile
`evals/harbor/suites/<name>.profile.yaml`, from the interview and the calibration:
- `work_types`: one per work type the admin picked, each with `weight` (the shares from step 1; any positive numbers, they are relative)
  and `tasks` (names or fnmatch patterns; the first match wins). Map every task: an unmatched one counts as `unassigned` with weight 1.
  Map pull-request tasks by their `kind`, and the default suite's tasks as `calibrated.profile.yaml` does.
- `anchors`: the anchors from step 5.
- Thresholds: leave out `max_context_increase` and `max_initial_context_increase` (defaults +10% and +2%) unless the admin asked for
  another bar. Say what a lower one costs: more flagged runs that need a look.

Run the static checks, including the profile check in `SKILL.md`. Done when: the profile check prints `true`.

## 7. Make it the environment's suite
After a yes: set `eval_suite: suites/<name>.yaml` under `variables:` in the environment's `bundles/evals` target, then ship it.
- `KIT_CI=github`: a pull request with the suite, the profile, the tasks and the target change, after the admin's OK.
- `KIT_CI=none`: after the admin commits, a two-part `bundles/evals` handoff (kit-admin rule 7).

Say it again before the deploy: this starts a new baseline, so the first nightly run is `no_baseline` and the gate compares from the second.
Done when: `true` once both Jobs' default shows it:
```bash
for j in cap-harbor-regression cap-harbor-codex; do
  databricks jobs list --name "$j" -p P -o json | jq -r '.[0].job_id' | xargs -I{} databricks jobs get {} -p P -o json \
    | jq -r '.settings.parameters[] | select(.name == "suite") | .default'
done
```
The nightly canary and the after-change run follow it. Pausing either is kit-admin's `change.md`, "the nightly run and the after-change run".

## 8. Hand over
The decisions file, then a short report covering:
- the suite and its work types and weights;
- what each work type rests on: own tasks, a public dataset, or untested;
- the oracle, nop and calibration results;
- the MDE the next verdicts will report;
- the cost per night;
- what's still open.

The **Defaulted** table comes last. Offer `adjust.md` for later changes.
