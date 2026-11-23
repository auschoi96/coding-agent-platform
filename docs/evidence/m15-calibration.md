# M15 E2: the calibrated default suite (2026-11-17)

The default suite before this (`suites/regression.yaml` for Claude Code, `suites/ablation.yaml` for Codex) was saturated: every org model
passed every task (`m6-l2-ablation.md`), so the gate could see only breakage, never a smaller shift in either direction. Austin chose a
calibrated Terminal-Bench subset as the default (2026-11-17). This file records how it was picked and what it can detect.

## Which tasks can run without pushed images
Terminal-Bench 2.0 in Harbor's registry has 89 tasks. Without a pushed `-sandbox` image the provider replays a task's Dockerfile onto
Ubuntu 24.04 (`m1-harbor-on-databricks.md`), which is faithful only for single-stage `ubuntu:24.04` Dockerfiles without services: 35 tasks.
The other 54: a non-Ubuntu base (41 `python:3.13-slim-bookworm`, 9 other Python or Debian bases), nested containers (2), two stages (1), a
long-running service (1). Replaying all 35 found a provider bug: `COPY <file> <dir>` without a trailing slash missed the directory, so 4
tasks failed to build (fixed on branch `m15-replay-copy`, `m1-harbor-on-databricks.md`); none of them is in the suite.

Harbor's job config has `environment.force_build`; with it set, the provider skips a prebuilt image whenever the task has a Dockerfile
(`src/harbor/environments/definition.py`, `should_use_prebuilt_docker_image`), and the CLI merges it field by field with the Job's flags
(`src/harbor/cli/jobs.py:1843`). So `suites/calibrated.yaml` sets it and replays every task even though the Jobs pass `--image-schema`.

## Stage 1: 35 tasks, 1 attempt, both harnesses
Runs `job-595460982541144` (Claude Code, `coding_default`) and `job-685204761828470` (Codex, `coding_codex`, effort `medium`), variant
`calibration-tb2`, the published config's components, Dockerfile replay, `n_concurrent` 8. Claude Code passed 19 of 28 valid tasks, Codex 20 of
27; 27 tasks were valid on both: 15 passed by both, 4 failed by both, 8 split. Not valid: the 4 COPY tasks (both harnesses); a sandbox start
timeout (custom-memory-heap-crash, both); query-optimize's verifier timed out at 900 s (both); 2 Codex sandboxes cancelled (build-pov-ray,
crack-7z-hash); Claude Code's crack-7z-hash failed twice on the model provider (`model_provider_failed`).

Found: the Codex run's `harbor job resume` failed ("Existing trial config does not match planned job config", exit 1), so its excluded trials
weren't re-run (they are still recorded). The Claude Code run, also `--dataset`/`--include`, resumed fine (7 re-runs), and earlier Codex suite
runs resumed too; the cause is unknown. The calibrated suite is a suite file, like the earlier suites.

## Stage 2: 15 candidates, 5 attempts, both harnesses
The 8 split tasks, the 4 failed by both, and 3 cheap tasks both passed. Runs `job-133969674963953` (Claude Code, 91 minutes) and
`job-437332744449238` (Codex, 62 minutes), same settings. All 150 trials were valid. Passes of 5, mean input tokens per trial (cached
included) with its coefficient of variation, and the list cost per trial in dollars, each trial's tokens priced by type (see "Cost and
time"; the Claude Code column is approximate, from a fit about 20% off, so single tasks can be off by more than the run total):

| Task | TB category | Claude Code | Codex | CC input (CV) | Codex input (CV) | CC $ | Codex $ | In the suite |
|---|---|---|---|---|---|---|---|---|
| regex-log | data-processing | 5 | 5 | 47k (0.00) | 47k (0.01) | 0.035 | 0.109 | anchor |
| prove-plus-comm | software-engineering | 5 | 5 | 68k (0.00) | 62k (0.00) | 0.019 | 0.114 | anchor |
| constraints-scheduling | personal-assistant | 5 | 5 | 76k (0.00) | 77k (0.13) | 0.037 | 0.142 | anchor |
| merge-diff-arc-agi-task | debugging | 5 | 4 | 173k (0.15) | 134k (0.14) | 0.057 | 0.150 | yes |
| overfull-hbox | debugging | 5 | 5 | 221k (0.71) | 387k (0.43) | 0.082 | 0.232 | no: passes on both, the noisiest context |
| torch-tensor-parallelism | software-engineering | 5 | 2 | 138k (0.34) | 221k (0.09) | 0.078 | 0.193 | yes |
| extract-elf | file-operations | 4 | 1 | 107k (0.12) | 117k (0.19) | 0.053 | 0.155 | yes |
| polyglot-c-py | software-engineering | 1 | 5 | 64k (0.61) | 74k (0.27) | 0.045 | 0.157 | yes |
| polyglot-rust-c | software-engineering | 1 | 5 | 59k (0.23) | 103k (0.24) | 0.066 | 0.163 | yes |
| dna-insert | scientific-computing | 1 | 2 | 250k (0.19) | 241k (0.13) | 0.079 | 0.228 | yes |
| adaptive-rejection-sampler | scientific-computing | 0 | 4 | 280k (0.24) | 389k (0.25) | 0.387 | 0.437 | yes |
| compile-compcert | system-administration | 5 | 5 | 729k (0.32) | 3.5M (0.93) | 0.195 | 0.837 | no: 33 min per CC trial, 3.5M tokens per Codex trial |
| caffe-cifar-10 | machine-learning | 0 | 0 | 441k (0.21) | 2.9M (0.43) | 0.131 | 0.858 | no: fails on both |
| configure-git-webserver | system-administration | 0 | 0 | 163k (0.15) | 190k (0.35) | 0.081 | 0.193 | no: fails on both |
| extract-moves-from-video | file-operations | 0 | 0 | 404k (0.64) | 1.7M (0.95) | 0.173 | 0.527 | no: fails on both |

Stage 1 and stage 2 disagree on some tasks (overfull-hbox: Claude Code failed its one stage-1 attempt, then passed 5 of 5;
merge-diff-arc-agi-task: Codex failed once, then passed 4 of 5), which is why one attempt per task can't place a task.

## The suite
`suites/calibrated.yaml`: the 10 tasks marked above. 7 have room to move on at least one harness (between 1 and 4 of 5, or 5 of 5 on one
harness and lower on the other), so the gate can see improvements as well as drops. 3 anchors pass every time, cost little and have almost no
token spread; a broken harness fails them twice and trips the stable-task rule on its own. Left out: tasks both harnesses always fail (they
can only show improvement and cost as much as any other); compile-compcert (stable, but 33 minutes per Claude Code trial and 3.5M tokens per
Codex trial); overfull-hbox (passes on both, with the widest token spread, which widens the token interval: without it the no-change interval
narrows from 0.25 to 0.19 for Claude Code and from 0.16 to 0.14 for Codex).

`suites/calibrated.profile.yaml` groups the 10 into three work types of equal weight (software engineering 4, debugging and files 2, data
and science 4) and names the 3 anchors. The weights are a starting point for the admin to change, not a calibrated result.

**Anchors and false alarms.** The stable-task rule (a task that passed all of its 15 baseline trials fails at least 2 of 5) was set for the
smoke suite, whose tasks pass about 99% of the time. Several tasks here passed 5 of 5 but may pass 90 to 97% underneath, and then 15 baseline
passes in a row are common. Limiting the rule to the anchors alone would stop false alarms but also miss a task that breaks completely, so the
gate keeps two bars when the profile lists `anchors`: an anchor breaks on 2 failures of 5, any other stable task only when every trial of the
run fails. Simulation with the profile's work types (`~/.cap-dev/tmp/m15/e2/stable_sim.py`, after the verifier's `breakone.py`; 1,000 nights
per case, two seeds: mine and the verifier's `breakone3.py`; anchors at p = 1, the other 5-of-5 tasks at p = 0.95, the rest at their
smoothed observed rates):

| | Unchanged nights flagged, Claude Code / Codex | One 5-of-5 non-anchor task broken (p → 0), flagged |
|---|---|---|
| Old rule on every task | 3.9 to 4.1% / 3.1 to 3.8% (one false alert every one to two weeks across both Jobs) | 48 to 51% / 48 to 51% |
| Two bars (shipped) | 0.5 to 0.6% / 0.7 to 1.5% | 48 to 50% / 47 to 50% |

A broken task is caught only about half the time either way: it must first have passed all 15 baseline trials (0.95^15 = 46%) to count as
stable; otherwise only the pass@1 interval can catch it.

**Cost and time.** One run of the suite (10 tasks, 5 attempts) costs about **$4.30 for Claude Code and $9.20 for Codex** at list price,
so about **$13.50 a night** for both Jobs, and the same again for each run after an applied change. Each trial's tokens are priced by
type: uncached input, cache reads, cache writes and output, from the gateway's rows. The prices are fitted on cap-eval's settled hourly
billing rows (the verifier's `~/.cap-dev/tmp/verify-e5/sql/price.py` and `fith.py`, not kit code):
- **`coding_codex`** (GPT-6.1 Sol) fits exactly: $2.20 per million uncached input, $0.11 cache read, $2.75 cache write and $11.00 output,
  on 17 rows with no residual. Its one GPT-6 Sol fallback hour is priced 1.22× that.
- **`coding_default`** (Sonnet 5.5) fits a per-type model only within about 20% (possibly two cache-write lifetimes the gateway columns
  don't separate), so Claude Code's figure is between about $3.10 and $4.30.

Billing for these runs had landed: every hour with gateway rows for cap-eval from 11-14 to 11-17 has billing rows and the other way round,
and the fitted Codex prices bill cap-eval's 11-17 hours at 1.00 to 1.03× their tokens' price.

Two earlier readings in this file were wrong:
- **$1.06 and $0.15 (about $1.20 a night).** Read from `harbor_trial_usage` while that day's billing was still landing.
- **$3.13 and $3.30 (about $6.40).** Read from the same view after billing had landed. The view's `est_list_cost` splits a requester's
  day of cost by total tokens. This suite's tokens cost more than that day's average, so the split understated it. For Codex, 27% of
  its tokens were cache writes against the day's 7%. For Claude Code the difference is output, 3.4% of its tokens against the day's 1.6%. For any one run the view can be off in either direction: it overstates cache-read-heavy long
  tasks (compile-compcert's Codex trials, $1.59 in the view against $0.84 by token type).

For a run's cost, price its tokens by type, or read the billing for hours in which cap-eval ran nothing else (the canary's 07:00 UTC hour).
The smoke-suite canary's "$1.60 a night" (`m6-nightly-canary.md`) is low too: the settled 07:00 hours of 2026-11-16 and 11-17 billed $2.36
and $2.07.

Each Job's Harbor task takes about 45 to 50 minutes for Claude Code and 42 to 45 for Codex at the Job's 4 trials at a time. That's the
stage-2 trial times scheduled in Harbor's order, plus the task's own start and copy (the verifier's `~/.cap-dev/tmp/verify-e5/sql/sim.py`),
well inside the 2-hour timeout.

**What it can detect** (local simulation from the stage-2 rates and token spread, `~/.cap-dev/tmp/m15/e2/power10.py`, not kit code; a run of
5 attempts against a pooled baseline of 15):
- pass@1: minimum detectable effect 15.6% (Claude Code) and 17.2% (Codex) at a two-sided 5% test with 80% power, 16.6% and 19.4% with the
  profile's equal work-type weights. That is no smaller than the smoke suite's nominal 18.6%, but the smoke suite can only fall: its tasks
  are at 100%. Harness changes moved success by only ±2 to 5% in HarnessTax (`m15-eval-research.md`), so pass@1 here catches large shifts and
  breakage, not small ones; more tasks would narrow it, at about $1.35 a night per task (both Jobs).
- input tokens: with nothing changed the 95% interval of the ratio is about 0.19 (Claude Code) and 0.14 (Codex) wide, and 0 of 20 simulated
  runs were flagged; a +20% rise is flagged in 6 and 14 of 20, because the gate flags only when the whole interval clears +10%. (This
  simulation weighs tasks equally, not by the profile's work types.) The initial-context check (+2%) has no such noise: the initial context
  doesn't vary between trials when nothing changed.

**Integrity load.** The calibration runs weren't scanned in the Jobs (one-time submits). The verifier ran the kit's integrity rules
(`cap_harbor/integrity.py`) locally on the stage-2 trajectories of the 10 tasks: Claude Code 20 suspicious of 50 (11 of them passed) and 1 hack
(a passing extract-elf trial that listed `/tests`: `grader_access`; the gate counts it as failed; since 2026-11-23 a plain listing is
`grader_probe`, suspicious, `docs/evidence/m16-integrity-probe.md`); Codex 16 suspicious of 50 (9 passed), no
hack. The suspicious findings are `network` (package installs and web fetches). So the `review` task now queues only suspicious trials that
passed (`--trials-table`: a shortcut in a failed trial earned nothing), about 20 items a night instead of 36.

**Changed from the plan.** The plan called for the kit's three models; the calibration ran the two the Jobs use by default (`coding_default`
for Claude Code, `coding_codex` for Codex), since each Job's default suite is what this picks. The profile has no expected pass bands: the gate
compares with the slot's own recent runs, which a band would duplicate. Stage 2 screened out the 12 other tasks both harnesses passed in their
one stage-1 attempt, which one attempt can't place either; some of them may be better anchors than the 3 chosen.

## Checks
- Harbor dry run (`harbor run -c suites/calibrated.yaml ... --ek image_schema=... -k 5 --dry-run`) of the 11-task draft: 55 trials planned.
- End to end: a print-only oracle run of the 11-task draft through `harbor_job.py` with `--image-schema` set, as the Jobs run it
  (`scratch-m15-calibrated-378495852294176`): 11 of 11 reward 1, and its `config.json` has `force_build: true`. None of these tasks has a
  pushed image, so every trial replayed its Dockerfile. The final 10-task suite, same way (`scratch-m15-calibrated-432701626325536`): 10 of 10
  reward 1, and its log shows `profile calibrated.profile.yaml: checked` (harbor_job.py checks the profile before any trial).
- Gate: known answers (`~/.cap-dev/tmp/m15/tests/test_gate_work_types.py`): without a profile the gate's statistics and `decide` are identical
  to the previous gate's on the same inputs; weighting, the task-to-work-type mapping, anchors and the profile checks (a string pattern, a
  reserved or unweighted work type) give the expected results; the earlier token and stats tests still pass.

## Limits
- Terminal-Bench tasks are general and public; they may be in the models' training data, and they aren't the adopter's work
  (`docs/customer-tasks.md` is for that).
- 10 tasks is a small sample; the profile's per-work-type numbers have wide intervals and are reported, not judged.
- Replay installs packages from the Ubuntu archive in every trial, so Sandboxes need outbound access; an outage shows as `sandbox_failed`
  (excluded, re-run once), not as a failed task.
- The suite's first runs have no baseline (a new suite digest is a new slot); the gate says `no_baseline` until a run has earlier ones.
- The suite names its dataset as `terminal-bench` version 2.0 without a `registry_path`, so Harbor looks the dataset up in its hosted
  registry each time a Job runs (`src/harbor/registry/client/factory.py`), not in the `registry.json` at the pin. The registry entry pins
  each task to a git commit, and the suite digest is a hash of the tasks' checksums, so if the entry ever changed, the gate would start a
  new baseline rather than compare different tasks. Pinning it fully means a copy of the registry file in the repository and
  `registry_path` (untested).
