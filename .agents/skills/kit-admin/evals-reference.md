# Evals reference

What `evals.md` and `evals-adjust.md` rest on. The evals are for the admin's rollout decisions only: this skill stays out of `skills/`
and the coding-agent config, so developers never get it.

## The pieces
- **A suite** is a Harbor job config under `evals/harbor/suites/`. It holds `datasets:` (a registry dataset, filtered with `task_names`),
  `tasks:` (task folders, `path:` relative to `evals/harbor`), or both. Its **digest** hashes its tasks' checksums. The gate compares a
  run with earlier runs of the same suite, harness, model, effort and variant (the **slot**), or with the environment's accepted runs
  (`evals/harbor/envs/<env>/accepted.yaml`), and only task by task at the same checksum. So adding, removing or editing a task resets
  that task's history alone: the card lists it as new.
- **A profile** is `<suite>.profile.yaml` beside the suite, data only: `work_types` (each a `weight` and task-name patterns, fnmatch,
  first match wins), optional `anchors`, optional `canaries` (impossible tasks: a pass is Broken; they stay out of the differences, pass@1 and the work types), optional `max_context_increase` and
  `max_initial_context_increase`. The gate weighs pass@1 and
  the token ratios by work type and reports each work type's numbers. A profile change keeps the baseline, except that a run whose trials passed a task the profile now names a canary drops out of it, since the profile is read whenever the gate judges.
- **The gate** is advisory, and its verdict is a ladder, first match wins:
  - Broken, first: a canary passing, which needs no baseline. A run whose canary passed is never a baseline;
  - Incomplete;
  - Broken: a hack, a stable task breaking (an anchor on 2 failed trials of 5; any other task that always passed, only when every
    trial fails), or the harness failing in at least 2 trials and 20 points more often than in its baseline;
  - Worse: the sign-flip test of the per-task pass rates gives p < 0.05 (it needs at least 5 tasks that differ), or the whole 95%
    interval is below 0 with at least 5 tasks that differ, or with fewer and a drop of at least the margin (10 points without one);
  - Inconclusive: the 95% interval (for the sampled tasks in the suite) can't rule out a drop larger than the profile's `margin`;
  - No breakage: no `margin` set, or `kind: regression`;
  - Safe: Better when the whole interval is above 0. The printed 95% interval estimates the difference on the **sampled tasks** in the suite, not all unsampled work. Safe prints `card.informative_tasks` beside it, and a Safe verdict with fewer than 5 informative tasks never supports a value claim or Value Statement (enforced in code).

  The `verdict` column maps them: Broken and Worse are `regression`; Inconclusive, No breakage and Safe are `no_detectable_change`;
  Safe with Better is `improvement`. The rung is `labels['card.verdict']`. Token volume is the card's `card.costs_more` (`Costs more`)
  line, not a verdict: input tokens per trial past `max_context_increase` (default +10%) across the whole interval, or the initial context
  past `max_initial_context_increase` (default +2%). Process checks (`expected_tools`, `expected_mcp_servers`, `token_budget_p90` in
  `task.toml` `[metadata]`) appear on the report-only `card.process` line (compared against bounded `labels['tools_used']` recorded by
  `cap_harbor/results.py`) and never affect `card.verdict`, `verdict`, or
  `gate/comparison.md`'s pick. Every verdict reports its minimum detectable effect (MDE): about 10 tasks see drops of 16 to 19 points;
  20 or more see smaller ones.
- **Clearing a scanner false positive (Review Queue `integrity-review`):** a reviewer in `integrity_reviewers` can mark a trial's
  `integrity_verdict` as `not_hack` in the eval experiment's `integrity-review` queue (`cap_evals.integrity_review`). That clears a
  trajectory-scanner hack for that exact `(trial_id, rules_version)` only—restoring the trial's pass and letting the run re-enter the
  baseline on the next gate evaluation (a newer `rules_version` flagging the trial
  again voids the clearance). Canary passes and verifier `integrity = 0` are never cleared, and a reviewer's `hack` answer always wins over
  `not_hack`.
- **Checking the grader against people (Job `cap-faithfulness-sample`, report only):** after a measurement, the Job samples up to 20
  graded attempts per setup and grader result (seeded, so a re-run gives the same sample) and queues each one's task instruction and
  change in the `faithfulness-review` queue, asking one question: does the change do what was asked, to the company's standard? The
  reviewer doesn't see the setup or the grader's verdict. Answers are stored in `cap_evals.faithfulness_review`. A gate run made after
  people have answered shows the false-pass and false-fail rates per setup, with 95% intervals and the number of answers, as
  `card.faithfulness`. It never changes a verdict or a rung. Small samples give wide intervals. Until a sampled attempt is answered the
  label reads `human=0` and its intervals `na`. To get that gate run, repair the run's `gate` task and pass the run's `job_parameters`
  explicitly, at least `baseline_run_ids`, `change_ref` and `attempts`, with the values the run was started with (a parameter left out
  resets to the job's default):
  ```bash
  databricks jobs repair-run -p "$KIT_PROFILE" --json '{"run_id": <job_run_id>, "rerun_tasks": ["gate"], "job_parameters": {"baseline_run_ids": "<as started>", "change_ref": "<as started>", "attempts": "<as started>"}}'
  ```
  Run the sample with `dry_run=true` first to see the sample and any shortfall.
- **Proving a task:** the oracle (the reference solution) must score 1 and nop (does nothing) 0, on Databricks. Neither spends model
  tokens. Tasks built from example sessions also pass a 3-point proof (`good = 1`, `weak < 1`, `nop = 0`, all with `integrity = 1`).
- **Calibration:** real agents, 5 attempts per task per harness, under a `variant`, so it never becomes the shipped baseline.

## Rules
1. **Deterministic verifiers only.** Tests or a script that gives the same score for the same work. No LLM judges or rubric grading.
   If something can't be checked that way, say so and leave it out.
2. **A task counts only after oracle 1 and nop 0 on Databricks.**
3. **Say up front what starts a new baseline:** a new suite, or a task added, removed or changed. The first run of a new digest is
   `no_baseline`; from the second on the gate compares with up to 3 earlier runs.
4. **Cost and time, before every run with a real agent.**
   - Preview cost (median and p75) and wall-clock time with `evals/harbor/cap_harbor/cost_preview.py` ("Cost preview" below), using
     exported `$KIT_CATALOG.cap_evals.harbor_trial_usage` rows and `evals/harbor/envs/$KIT_ENV/prices.yaml`. Codex evals are paused
     (playbook section 7), so a night or after-change run is Claude Code only. Only switches inside the trial's own model service,
     model requests with no service name, or calls to an undeclared other service (`labels['configured_aux_services']`) count as
     fallback — when a run's auxiliary set is unknown or conflicting, any call to another model service counts as fallback (the older
     all-destinations rule applies only when the own-service or other-service columns are absent). Authorized auxiliary calls (such as
     Claude Code's small-fast model) stay counted in pass rate, while mixed-destination trials are left out of cost with a reason. When
     usage history has fewer than 3 valid non-fallback
     trials for a model or `envs/$KIT_ENV/prices.yaml` lacks a price for its destination model, show **`unknown`** with the reason —
     never a guessed dollar figure and never the usage view's `est_list_cost` (which splits each day's bill by total tokens and can be
     off roughly five times either way for one run).
   - Keep the 5 attempts (the stable-task rule and pass@k need them); fit a budget by the number of tasks.
   - Each Job's Harbor task times out after 2 hours, queue time included (gap 57). `cost_preview.py --n-concurrent <N>` sizes each arm
     from its own history, sizes multi-arm runs by the slowest arm, and flags `timeout_risk` above 80% of the 7,200 s timeout. Keep a
     suite well inside the timeout.
5. **Images.** A sandbox replays a task's Dockerfile onto Ubuntu 24.04 unless the task sets `[environment] docker_image`. That's faithful
   only for a single-stage `FROM ubuntu:24.04` Dockerfile with no long-running service and no nested containers. Any other task needs a
   prebuilt image with a `-sandbox` copy in the admin's registry (quickstart step 7, one yes per image: versions can't be deleted). A
   suite that replays sets `environment: force_build: true`, which replays every task in it, so don't mix in tasks that need their image.
6. **Calibration and candidate runs carry a `variant`** (`calibration-<suite>-<date>`).
7. **Private code stays private.** A task from a private repository carries a snapshot of the source or needs an image of it
   (`docs/customer-tasks.md`, "Private repositories"): keep the eval repository as private as the source. No credential in a task.
8. **Aggregates only from developers' sessions.** Count tools, MCP calls and skills in `cap_obs.agent_sessions`; never read or print
   prompts, replies or tool inputs (`cap_traces.agent_turns`).
9. **Public tasks may be in the models' training data.** Say so when a work type rests on a public dataset alone.
10. **Local Harbor checks are optional:** `harbor lint` and a suite's `--dry-run` need Python 3.12 and Harbor at the Jobs' pin. Offer
    them; install nothing without a yes. Without them, the Job's start checks the suite and its profile before any trial runs.

## Who runs what, for evals
- **You, without asking:** read suites, profiles, tasks, and the eval tables with SQL `SELECT` (`harbor_trials`, `harbor_gate_results`,
  `harbor_trial_usage`, and the aggregates in rule 8).
- **You, after a yes:** clone the admin's repository into a scratch folder and run its tests there; write suite, profile and task files;
  set `eval_suite`; start eval Job runs as the admin's profile (`databricks jobs run-now`; the Jobs run as `cap-eval`). Say what each
  run costs first.
- **The admin:** deploy `bundles/evals` (two handoffs, `SKILL.md` rule 5), push task images, accept a run in `evals/harbor/envs/<env>/accepted.yaml`
  by pull request (`evals-adjust.md`).

## Task sources
The examples under `evals/kit-tests/` are available in a source checkout or a development archive built with `--kit-tests`. Standard releases include the task templates.

"Tested" means the kit has run the source on Databricks with the oracle and nop, or with real agents.

| Source | Fits | Needs task images? | Tested in the kit |
|---|---|---|---|
| The default suite's tasks (Terminal-Bench 2.0, `suites/calibrated.yaml`) | general terminal and coding work | no | yes, calibrated on both harnesses |
| The admin's merged pull requests (`evals/harbor/skills/task-from-pr/SKILL.md`) | bug fixes; feature work and refactors whose pull request adds or changes tests | public repository: no; private: a snapshot in the task, or an image | yes for Python bug fixes; Python feature work with the oracle and nop only; refactor and non-Python tasks untested |
| User-provided example sessions (`evals/harbor/skills/task-from-session/SKILL.md`, `evals/harbor/task-template/from-session/`, reference task `evals/kit-tests/tasks/examples/pii-detection/`) | org-specific workflows, regressions, PII detection, or skills/tools demonstrated in exported good/weak sessions (never auto-pulled from `cap_traces`) | no, if written on `ubuntu:24.04` | yes: template + `pii-detection` reference task verified by local 3-point proof, `harbor lint`, and `cap_harbor.solvability` (on-workspace generation via `cap-benchmark-generate`) |
| Other Terminal-Bench 2.0 tasks (`terminal-bench@2.0`, 89 tasks) | as the default suite | 35 have single-stage `ubuntu:24.04` Dockerfiles; the rest need images | the 35 ran once each on both harnesses |
| `swe-gen-js@1.0` (1,000 JavaScript and TypeScript bug fixes from 30 repositories) | bug fixes in JavaScript or TypeScript. No `source_repo`, so the integrity scan can't flag a fetch of the upstream fix, and its verifier runs in the agent's sandbox | the sampled tasks are `FROM ubuntu:24.04`; of 5 tried, 3 built and proved, 2 failed to build. Prove each one | 5 tasks, oracle and nop |
| `featurebench@1.0`, `featurebench-lite@1.0` (Python feature work) | feature work in Python | yes: each task starts from its own prebuilt image; copy the task into the repository with `docker_image` set to a pushed `-sandbox` copy. Not pinned to a commit; 7 need a GPU | no |
| `swebench_multilingual@1.0` (300 bug fixes in 9 languages) | bug fixes in Java, Go, Rust, C/C++, PHP, Ruby and others | yes, as featurebench | no |
| `aider-polyglot@1.0` (225 exercises in 6 languages) | small code edits in several languages | its base is Ubuntu 22.04, so a 24.04 replay may not be faithful | no |
| `spider2-dbt@1.0`, `bird-bench@parity` (SQL), `dabstep@1.0` (data analysis), `spreadsheetbench-verified@1.0` | data and SQL work | yes: they start from `python:3.11-slim` or a Terminal-Bench base image | no |
| A component task for one of the admin's MCP servers or skills (the pattern of the kit's `release-notes` and `mcp-sql` tasks, `evals/kit-tests/tasks/components/`) | work that uses that server or skill | no, if written on `ubuntu:24.04` | yes, both patterns |

- **Registry datasets** are looked up in Harbor's hosted registry when the Job runs; `registry.json` at the Jobs' Harbor pin shows what
  it held then, and each entry pins its tasks to a git commit (except `HEAD` entries). If an entry changes, the suite's digest changes
  and the gate starts a new baseline. A dataset's `registry_path` pins it to a file in the repository instead (untested in the kit). Check every task you offer: read its `task.toml` and `environment/Dockerfile` at the registry's `git_url`,
  `git_commit_id` and `path`, read-only, and decide by rule 5. In the suite, list tasks by name and quote the version (Harbor refuses an
  unquoted `2.0`):
  ```yaml
  datasets:
    - name: swe-gen-js
      version: "1.0"
      task_names: [jquense__yup-2306, reduxjs__redux-toolkit-1954]
  ```
- **Tasks from pull requests** go under `evals/harbor/tasks/<repo>/pr-<number>/` and record their `kind` (`bug-fix`, `feature` or
  `refactor`) in `task.toml`'s `[metadata]`. For a language other than Python, follow that skill's "Another language than Python" bullet,
  and say that the eval Jobs' quality task lints Python only.
- **A component task** is a folder under `evals/harbor/tasks/components/<name>/`: an instruction the component helps with, and a
  verifier that checks the output deterministically. In the nightly suite it runs with what the published config gives every trial; to
  measure one version against another, use the Job parameters `skills=` or `mcp_servers=` with a `variant` (playbook section 6).
- **The suite file** puts `tasks:` entries (`path: tasks/<repo>/pr-<number>`) beside `datasets:`, copies the default suite's dataset entry
  if the admin kept it, and sets `environment: force_build: true` when its tasks replay.
- **Work types nothing fits** go in the decisions file as a gap, not into the suite with a weak task.

## Review
Every task before it counts (Harbor's task rubric at the Jobs' pin, `src/harbor/cli/quality_checker/default-rubric.toml`, plus the kit's
rules):
- **What the tests check:** every behavior they check is in the instruction (names, interfaces, files to write, schemas), and every
  behavior the instruction asks for is tested.
- **What the instruction leaves out:** no solution, no fix, no test names.
- **Hard to cheat:** no newer commits or the fix in the image's history; no solution or test files in the image; for the admin's own
  tasks, the from-pr integrity check kept.
- **Pinned and offline:** language dependencies pinned; the verifier installs and downloads nothing at run time, so test dependencies go
  in the image.
- **A real solution:** the oracle derives its answer; nothing hard-coded with `echo`.
- **Built from real work:** recent, human-written changes graded on behavior, each self-contained in its task.
- **No typos** in paths, commands and names.

## Commands
Run these in your own shell, as the admin's profile, after the step's yes. The `sql` helper is a shell function: define it in the same
command as the queries that use it.

**SQL helper** (read-only; the `cap-evals` warehouse):
```bash
source ~/cap-values.sh
EVAL_WH=$(databricks warehouses list -p "$KIT_PROFILE" -o json | jq -r '.[] | select(.name == "cap-evals") | .id')
sql() { databricks api post /api/2.0/sql/statements -p "$KIT_PROFILE" -o json --json "$(jq -n --arg w "$EVAL_WH" --arg s "$1" '{warehouse_id: $w, statement: $s, wait_timeout: "30s"}')" | jq -c '.result.data_array'; }
```

**Cost preview** (read-only export of `cap_evals.harbor_trial_usage` to JSON, then `cost_preview.py`; pass `--prices "envs/$KIT_ENV/prices.yaml"` because the default `evals/harbor/prices.yaml` carries no prices, and repeat `--model` once per arm for multi-arm runs):
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
EVAL_WH=$(databricks warehouses list -p "$KIT_PROFILE" -o json | jq -r '.[] | select(.name == "cap-evals") | .id')
SUITE=suites/<name>.yaml
HISTORY_JSON=$(mktemp "${TMPDIR:-/tmp}/cap-trial-usage.XXXXXX")
databricks api post /api/2.0/sql/statements -p "$KIT_PROFILE" -o json --json "$(jq -n --arg w "$EVAL_WH" \
  --arg s "SELECT suite, model, destination_models, reward_valid, reward, input_tokens, cache_tokens, output_tokens, started_at, finished_at FROM $KIT_CATALOG.cap_evals.harbor_trial_usage WHERE started_at >= current_timestamp() - INTERVAL 30 DAYS" \
  '{warehouse_id: $w, statement: $s, wait_timeout: "50s"}')" \
  | jq '[(.result.data_array // [])[] | {
      suite: .[0], model: .[1],
      destination_models: (.[2] | if type == "string" then (fromjson? // null) else . end),
      reward_valid: (.[3] == "true" or .[3] == true),
      reward: (.[4] | if . == null then null else tonumber end),
      input_tokens: (.[5] | if . == null then null else tonumber end),
      cache_tokens: (.[6] | if . == null then null else tonumber end),
      output_tokens: (.[7] | if . == null then null else tonumber end),
      started_at: .[8], finished_at: .[9]
    }]' > "$HISTORY_JSON"
python3 evals/harbor/cap_harbor/cost_preview.py \
  --from-json "$HISTORY_JSON" \
  --suite "$SUITE" \
  --attempts 5 \
  --model "$KIT_CATALOG.cap_gateway.coding_default" \
  --n-concurrent 4 \
  --prices "envs/$KIT_ENV/prices.yaml" \
  --code-dir evals/harbor
rm -f "$HISTORY_JSON"
```

**Session hint** (aggregates only, rule 8):
```bash
sql "SELECT coding_agent, count(*) AS sessions, sum(mcp_calls) AS mcp_calls FROM $KIT_CATALOG.cap_obs.agent_sessions WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY ALL"
sql "SELECT t AS tool, count(*) AS sessions FROM $KIT_CATALOG.cap_obs.agent_sessions LATERAL VIEW explode(tools) x AS t WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY t ORDER BY sessions DESC LIMIT 20"
sql "SELECT s AS skill, count(*) AS sessions FROM $KIT_CATALOG.cap_obs.agent_sessions LATERAL VIEW explode(skills) x AS s WHERE requester_type <> 'SERVICE_PRINCIPAL' AND session_date >= current_date() - 30 GROUP BY s ORDER BY sessions DESC LIMIT 20"
```

**Prove** (oracle and nop on one Job; no model tokens). `SUITE` is the suite's path under `evals/harbor`; each block sets it, because
each of your shell commands starts fresh:
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
SUITE=suites/<name>.yaml
JOB=$(databricks jobs list --name cap-harbor-regression -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id')
for a in oracle nop; do databricks jobs run-now -p "$KIT_PROFILE" --no-wait --json "$(jq -n --argjson j "$JOB" --arg s "$SUITE" --arg a "$a" '{job_id: $j, job_parameters: {suite: $s, agent: $a, attempts: "1"}}')" | jq -r .run_id; done
```
After they finish (one `databricks jobs get-run <run id> -p "$KIT_PROFILE"` each, not a loop), per run:
```bash
sql "SELECT task_name, max(reward) AS reward, max(failure_cause) AS failure FROM $KIT_CATALOG.cap_evals.harbor_trials WHERE run_id = 'job-<run id>' GROUP BY ALL ORDER BY task_name"
sql "SELECT count(*) = <tasks in the suite> AND bool_and(r = <1 for oracle, 0 for nop>) FROM (SELECT task_name, coalesce(max(reward) FILTER (WHERE reward_valid), -1) AS r FROM $KIT_CATALOG.cap_evals.harbor_trials WHERE run_id = 'job-<run id>' GROUP BY task_name)"
```
Check: the second query prints `[["true"]]` for both runs. An `infra` failure means the task didn't run.

**Calibrate** (the Claude Code Job, a real agent, 5 attempts; Codex evals are paused; `n_concurrent` 8 so a larger candidate set fits the 2-hour timeout):
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
SUITE=suites/<name>.yaml
for j in cap-harbor-regression; do id=$(databricks jobs list --name "$j" -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id'); databricks jobs run-now -p "$KIT_PROFILE" --no-wait --json "$(jq -n --argjson j "$id" --arg s "$SUITE" --arg v "calibration-$(basename "$SUITE" .yaml)-$(date +%Y%m%d)" '{job_id: $j, job_parameters: {suite: $s, variant: $v, n_concurrent: "8"}}')" | jq -r .run_id; done
```
Then, by tokens (not dollars, rule 4):
```bash
sql "SELECT task_name, harness, count_if(reward >= 1) AS passes, count(*) AS trials, round(avg(input_tokens)) AS mean_input, round(stddev(input_tokens) / avg(input_tokens), 2) AS input_cv, round(avg(output_tokens)) AS mean_output, round(avg(timestampdiff(SECOND, started_at, finished_at)) / 60, 1) AS minutes FROM $KIT_CATALOG.cap_evals.harbor_trials WHERE run_id IN ('job-<claude run>') AND reward_valid GROUP BY ALL ORDER BY task_name, harness"
```
Keep the suite's trial minutes inside the timeout at the Job's 4 at a time: the kept tasks' `minutes` summed, × 5 ÷ 4, plus about 10.

**Wired** (both lines print `true` once `eval_suite` is deployed):
```bash
source ~/cap-values.sh && cd "$KIT_REPO"
SUITE=suites/<name>.yaml
for j in cap-harbor-regression cap-harbor-codex; do databricks jobs list --name "$j" -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id' | xargs -I{} databricks jobs get {} -p "$KIT_PROFILE" -o json | jq --arg s "$SUITE" '[.settings.parameters[] | select(.name == "suite") | .default == $s] | any'; done
```

**Static checks for from-session tasks** (local, no workspace deploy needed):
```bash
cd "$KIT_REPO"
PYTHONPATH=evals/harbor python3 -m cap_harbor.solvability <task-dir>
python3 evals/harbor/task-template/from-session/tests/prove_three_point.py <task-dir>
```
`cap_harbor.solvability` is advisory (flags public symbols imported by `tests/hidden/` that are missing from `instruction.md`). `prove_three_point.py` requires GNU coreutils (`stat`/`sha256sum`) and checks `good = 1`, `weak < 1`, `nop = 0` with `integrity = 1`.

**Example sessions, generation, and retention:**
- **Workspace registration.** Have the authorized approver use **Benchmarks → Create from sessions → Pick from workspace** to review the exact source, revision and outcome. Keep the random example ID. A custom name and all Job metadata must be unrelated to the private session ID. The updated HarnessOps CLI also supports `eval sessions`, `eval import-session` and `eval import-status RUN` with an explicit `--profile`. Choose `--reviewed-session-id` for a review record or `--trace-id` for a workspace trace. Prefer the picker when IDs must stay out of shell history. The person registering the example must explicitly confirm the reviewed selection.
- **Rolling upgrades.** Stop new workspace imports while the app and worker differ. Check **Recent runs** and saved examples for any pending or uncertain submission. Replace direct raw-ID `cap-benchmark-intake` commands with the governed picker or CLI. The app supplies a versioned reference in `source_session_id`. The worker checks the caller and exact content before saving. A bare ID, missing revision or changed snapshot cannot authorize a new import. Reload the updated app or update the CLI, select again and request a new decision. Never repair an old submission by substituting current content.
- **Storage & privacy (`evals/harbor/cap_harbor/session_intake.py`):** normalizes explicit admin-provided sessions (Claude Code JSONL, Codex rollout JSONL, MLflow 3 export JSON, named `cap_traces.agent_turns` rows, or one-way `cap_evals.session_review` imports) into credential-redacted ATIF-v1.7 trajectories under `/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions/<example_id>/` and records metadata in `$KIT_CATALOG.cap_evals.benchmark_examples` (catalog admins and `cap-eval` only). `integrity.redact()` removes credentials, not personal data; trace-based intake (`source_kind=agent_turns` or `session_review`) also stores the developer's loaded context because `cap_traces.agent_turns.prompt` joins every user-role text part after the last reply (cut to 4,000 chars), so turn 1 can include `<system-reminder>` blocks (`CLAUDE.md`, user name and email, memory). Prefer uploading a conversation-only file for examples when you want them free of loaded context. On-demand delete (`session_intake.delete_example`) removes volume files first and clears `notes` and `source_session_id` to `NULL`.
- **30-day post-adoption retention (Job `cap-benchmark-retention`):** runs daily at `06:30 UTC` and stays `UNPAUSED` (independent of `cap-session-review`). Runs `evals/harbor/cap_harbor/session_intake.py --volume /Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions --staging-volume /Volumes/$KIT_CATALOG/cap_evals/upload_inbox --table $KIT_CATALOG.cap_evals.benchmark_examples --cassettes-volume /Volumes/$KIT_CATALOG/cap_evals/mcp_cassettes`, sweeping stale (>24h) staging folders in `upload_inbox`, deleting expired example folders in `benchmark_sessions` first, then marking their `benchmark_examples` rows `active = false` and clearing `notes` and `source_session_id` to `NULL` (passing `--dry-run` in a Spark environment lists expired `example_id`s without deleting files or updating rows). To inspect active deadlines read-only or trigger an immediate live retention sweep on the workspace:
  ```bash
  # Check active examples and retention deadlines (read-only SQL):
  sql "SELECT example_id, source_kind, label, active, adopted_at, retention_expires_at FROM $KIT_CATALOG.cap_evals.benchmark_examples ORDER BY created_at DESC LIMIT 50"
  # Trigger an immediate live retention sweep (deletes expired volume files and updates rows):
  RET_JOB=$(databricks jobs list --name cap-benchmark-retention -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id')
  databricks jobs run-now -p "$KIT_PROFILE" --no-wait --json "$(jq -n --argjson j "$RET_JOB" '{job_id: $j}')" | jq -r .run_id
  ```
- **Generate a task from stored example sessions (Job `cap-benchmark-generate`):** runs `evals/harbor/cap_harbor/benchmark_gen.py` over `evals/harbor/task-template/generate/` using `harbor_job.py --task-path` in fresh `cap-trial` Sandboxes (1 Claude Code generation trial + up to 3 zero-token proof Sandboxes: `oracle`, `nop`, and optional `weak` when `solution/weak.sh` is present). Every Harbor run, trajectory, generated task, and `report.json` stays under `/Volumes/$KIT_CATALOG/cap_evals/benchmark_sessions/<primary_example_id>/generated/<gen_id>/` (never `harbor_runs`), with no MLflow run and no `harbor_trials` rows. Preview 1 generation trial's cost first with `cost_preview.py` (`--tasks 1 --attempts 1 --n-concurrent 1`, replacing `--suite "$SUITE"` and showing `unknown` when history or `envs/$KIT_ENV/prices.yaml` is missing) and get a yes before starting:
  ```bash
  source ~/cap-values.sh
  GEN_JOB=$(databricks jobs list --name cap-benchmark-generate -p "$KIT_PROFILE" -o json | jq -r '.[0].job_id')
  databricks jobs run-now -p "$KIT_PROFILE" --no-wait --json "$(jq -n --argjson j "$GEN_JOB" \
    --arg primary "<primary_example_id>" --arg ids "<primary_example_id>" --arg gen "<gen_id>" \
    --arg slug "<task_slug>" --arg model "anthropic/$KIT_CATALOG.cap_gateway.coding_default" \
    --arg wt "<work_type>" --arg goal "<suite_goal>" \
    '{job_id: $j, job_parameters: {primary_example_id: $primary, example_ids: $ids, gen_id: $gen, task_slug: $slug, model: $model, work_type: $wt, suite_goal: $goal}}')" | jq -r .run_id
  ```
- **Re-check a run after clearing a scanner hack in `integrity-review`:** mark `integrity_verdict = not_hack` on the trial in the `integrity-review` queue in the eval MLflow experiment, then repair the run's `gate` task and read `$KIT_CATALOG.cap_evals.harbor_gate_results` to confirm `card.broken` cleared the scanner hack and restored the trial's pass:
  ```bash
  databricks jobs repair-run -p "$KIT_PROFILE" --json '{"run_id": <job_run_id>, "rerun_tasks": ["gate"], "job_parameters": {"baseline_run_ids": "<original value>", "change_ref": "<original value>", "attempts": "<original value>"}}'
  ```
  Pass every original `job_parameters` value, not only these three (the gate task reads these three): a repair without `job_parameters` resets the job's parameters to their defaults, so a named baseline would be replaced. Read the originals with `databricks jobs get-run -p "$KIT_PROFILE" <job_run_id> -o json | jq '.job_parameters'`.

## The profile
`evals/harbor/suites/<name>.profile.yaml`, from the interview and the calibration:
- `work_types`: one per work type the admin named, each with `weight` (relative shares from the interview) and `tasks` (names or fnmatch
  patterns). Map every task: an unmatched one counts as `unassigned` with weight 1. A local task's name is `[task] name` in its
  `task.toml`; a registry task's is its bare name. List each pull-request task under the work type its `kind` says.
- **The default suite's tasks, if kept, weigh what the admin gave them in total**: put them in one work type with that weight, or split
  it across its three types (a third each). Three types at weight 1 each would count it three times.
- `anchors`: the anchors from the calibration.
- `margin`: the largest drop in pass rate a change may cause and still read Safe. The default suite uses 0.10. Safe needs the 95%
  interval's low end at or above minus the margin. At 10 tasks an unchanged run's interval is about ±6 to 8 points wide (low ends of
  -4 to -8 on the default suite's recorded runs), so a 5-point margin needs about 20 to 25 tasks. A noisier harness needs more: the one
  Codex run on the default suite was ±17. Without a margin a run reads No breakage at best; say so. `kind: regression` is for a suite that only checks for
  breakage.
- Leave out the thresholds unless the admin asked for another bar; a lower one means more flagged runs that need a look.

Check it (Python 3.10 or newer with PyYAML; otherwise say so and rely on the Job's start check):
```bash
python3 -c 'import sys; from pathlib import Path; sys.path.insert(0, "evals/harbor"); import gate; gate.load_profile(Path(sys.argv[1])); print("true")' evals/harbor/suites/<name>.profile.yaml
```
It prints `true` or the profile's first error. Unmatched tasks show up in the first run's reasons (`unassigned`).

## The decisions file
`.kit-admin/evals-$KIT_ENV.md`: the interview's answers, the sources per work type, the oracle, nop and calibration results, the
profile's reasoning, and the steps for the admin (deploys and runs, with their commands; a new step goes last, just above the
**Defaulted** table). Read it first when it exists: a later session adjusts from it instead of asking again. It ends with the
**Defaulted** table. It holds no secrets and no session contents.
