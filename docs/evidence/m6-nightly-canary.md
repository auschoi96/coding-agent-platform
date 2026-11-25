# Evidence: the nightly canary, M6 Phase 1 item 4 (2026-11-03)

Item 4 as trimmed by Austin on 2026-11-03, after he asked "why are we making all these runners and jobs".
- **Kept, Databricks-native:** a nightly schedule on the two existing eval Jobs, and 5 attempts per task as their default.
- **Cut:** the post-merge CI trigger steps and the PR dry-run job. They are adopter-owned git glue (the scope rule), and the commands that
  replace them are in `docs/admin-playbook.md`.
- **Unchanged:** no new Jobs, workflows or runners.
- **Deferred:** the `@mlflow.test` checks wait for kit skills (item 4b, which waits on XTA-18623).

## What changed (`bundles/evals`)
- **Schedule.** Both `cap-harbor-regression` and `cap-harbor-codex` get `schedule` with `quartz_cron_expression: ${var.canary_cron}`
  (default `0 0 7 * * ?`, UTC) and `pause_status: ${var.canary_pause_status}` (default `UNPAUSED`).
- **Attempts.** The default `attempts` goes from 1 to 5 in both Jobs. Harbor reports pass@k for k in {2, 4, 5, …} up to the attempts, and
  the gate's pass^k and stable-task flag need repeats. Manual runs can still pass `attempts`.
- **Timeout.** The `harbor` task timeout goes from 3600 s to 5400 s (see the timings below).
- **Read back after the deploy** (dev, as cap-ci): both Jobs report the schedule
  `{'pause_status': 'UNPAUSED', 'quartz_cron_expression': '0 0 7 * * ?', 'timezone_id': 'UTC'}`, `attempts` default `5`, and a harbor
  timeout of 5400. The plan after the deploy was "0 to add, 0 to change, 0 to delete".

## The first 5-attempt runs (both Jobs started together, as the canary will; default parameters)
| | Claude Code `205109921985884` | Codex `923165416531488` |
|---|---|---|
| Suite | regression (4 tasks) × 5 | ablation (2 tasks) × 5 |
| `harbor` task | 37 min, including one re-run round | 34 min, including one re-run round |
| Excluded, then re-run | 1 `AgentSetupTimeoutError` (`large-scale-text-editing`) | 4 `AgentSetupTimeoutError` (1 `code-from-image`, 3 `financial-document-processor`) |
| Final trials | 20 of 20 passed; Harbor pass@2/4/5 = 1.0 | 10 of 10 passed; Harbor pass@2/4/5 = 1.0 |
| Rows recorded | 21 | 14 |
| Gate wait | 8 polls (about 16 min) | 8 polls (about 16 min) |
| Gate verdict | `no_detectable_change`, −31.7% to +53.3%, **MDE 62.6 points** | `no_detectable_change`, −20.8% to +20.6%, **MDE 30.6 points** |
| Baseline | 1 run (`job-864456548632620`; the slot is new since #57) | 3 runs, 7 trials per task |
| pass^5 | 1.0 | 1.0 |
| Gateway | 10 model 400s (the known one per default-image session), no 429s or fallbacks | no 4xx/5xx, no fallbacks |
| Estimated cost per success | $0.042 (a lower bound) | $0.075 (a lower bound) |

- **Cost per night.** 20 × $0.042 + 10 × $0.075 is about **$1.60 at list price**, a lower bound (billing for the day was still landing), plus
  the tokens of excluded attempts and serverless compute for about an hour per Job.
- **Concurrency.** The two Jobs ran side by side on different model services with `n_concurrent` 4 each and got no 429s, so no Harbor
  concurrency groups are needed.
- **MDE.** With 5 attempts it dropped from 86 to 121 points (1 attempt) to 31 to 63, and it shrinks as nights accumulate in the baseline (up
  to 3 runs). The remaining lever is more tasks (item 6).

## Found: agent setup is the weak spot
- **What failed.** Installing the agent CLI in the sandbox hit Harbor's 360-second agent-setup timeout on 5 of 35 attempts: 1 of 21 for Claude
  Code and 4 of 14 for Codex. Harbor classifies `AgentSetupTimeoutError` as `sandbox_failed`. One re-run round absorbed all of them, so
  every planned trial has a valid result.
- **Why it matters.** It is well above the Phase 2 exit criterion of infrastructure errors under about 2 to 3%, and it is why the `harbor`
  timeout went to 90 minutes.
- **Follow-ups (not done).** Harbor's agent-setup timeout multiplier (the `agent_setup_timeout_multiplier` trial setting, at the pin), or
  agents pre-installed in the `-sandbox` images.

## Not verified here
The scheduled trigger itself fires at 07:00 UTC after the merge. These runs were started by hand with the same defaults.

## 2026-11-25: dev's nightly and after-change run paused
Austin's question was whether dev's scheduled runs were for an admin's deploy or only for our development. The answer: in dev, only
for our development. The kit ships both paused, and an admin turns them on in their own `kit.yaml`. Austin chose "Pause both", and to
simulate a run with a one-time submit whenever a test needs one. `config/dev/kit.yaml` now sets `canary_pause_status` and
`change_eval_pause_status` to `"PAUSED"`, so the schedule and the file trigger stay deployed but paused. What follows from that
(the verifier's read):
- **The canary-missing alert pauses with the canary,** by design (`alerts.yml`), so a missing nightly raises nothing. The regression
  and infra-error alerts stay on, with no new runs to read.
- **The canary views empty out.** The dashboard's canary view and the command center's Overview read the last 7 days
  (`canary_latest.obo.sql`), so they show nothing about a week after the last nightly (2026-11-25).
- **Older baselines:** the gate's next manual or one-time run compares with the slot's older runs, and `card.baseline` says so.
- **A model or config change applied to dev is no longer evaluated by itself.** A proof that needs that runs the regression Job by
  hand or by a one-time submit.
