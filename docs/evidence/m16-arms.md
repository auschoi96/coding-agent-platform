# M16 PR-I: arms (several setups in one eval Job run)

PR-I runs a candidate setup beside the Job's own setup in one Job run, so a change is measured against what's shipped under the same
conditions. It comes in two parts (docs/plan.md M16 PR-I):
- PR-I1: arms from Job parameters (model, skills, MCP servers);
- PR-I2: candidate drop-ins and config from an inputs zip.

Session `coding-agent-platform-27` builds it ("-27 builds, I coordinate", Austin to the M17 session, 2026-11-23).

## PR-I1: arms from Job parameters

### Design
Design note: `~/.cap-dev/tmp/m16-lane/pr-i1-design.md` (v1 plus the v2 section).

**Interface:**
- The regression Job's parameter `arms` is a JSON list of candidates. Each one has a `name` (`[a-z][a-z0-9-]{0,39}`) and any of `model`,
  `skills`, `mcp_servers` and `variant`.
- With `arms` empty, the run is exactly the single run it was before.

**Arms are runs:**
- The Job's own setup is the arm `current` and keeps `job-<run id>`. The gate, the dashboards, the alerts and the canary read it as before.
- Each candidate is its own Harbor job and run, `job-<run id>-<name>`, with the `<run>/<job>/<trial>` layout every reader assumes. The
  verifier found that arm folders inside one run would have made integrity, quality and the results writer find no trials, and a hack
  would then pass unflagged.

**Variants:**
- A candidate always has a variant: `arm:<name>` unless given. When the Job has a variant (`pr:<n>`), it comes first:
  `<variant>+<arm variant>`. An ungated candidate without a variant would join an as-shipped slot as an unflagged baseline.
- No two arms share a (model, variant) slot.
- A candidate can't be `no-policy-tier`: the tier is the whole run's, so such an arm would run with the tier and be recorded as the
  control.
- A candidate identical to `current` apart from its variant is allowed, as a within-run A/A arm. It doesn't count as one of PR-K's
  nightly A/A runs.

**The manifest:**
- `<volume>/job-<run id>.arms.json` lists every arm with its run id, model, variant, components and config digest. It's written before
  any arm starts.
- Integrity, quality, review and the MLflow task reach every arm through `cap_harbor.arms.expand`, which drops duplicates, so a run
  listed beside its own arm isn't appended twice.
- Record-trials skips candidate arms: their variant is in the manifest, not the Job run's parameters.

**Running:**
- One Harbor process per arm. The next arm starts once the previous arm's job folder has `lock.json`: Harbor writes it after `Job.create`
  has cached every task (`harbor/job.py:187`, `:1117-1119`) and before any trial (`:1148`). The task cache is a fixed path
  (`constants.py:7`), and a download extracts into it without a lock (`tasks/client.py:436-445`), so two processes must never download
  at once.
- If the previous arm exits without a lock, or 10 minutes pass, the arms after it never start and the task fails.
- Each arm finishes (re-run, scrub, copy, model check) as soon as its own process exits. The arms share the 32 copy workers.

**Refused before any Sandbox:**
- more than 3 candidates;
- more than 200 Sandboxes at once;
- a registry-dataset source: `--dataset`, or a suite with `datasets:` such as the calibrated default or `evals/kit-tests/suites/regression.yaml`. This holds until the two-arm copy time is measured, and Austin's product call on it is pending;
- an existing run folder, local output or manifest.

**Not in PR-I1:**
- candidate drop-ins and config (PR-I2);
- a verdict across arms: the gate judges only `current`, so a candidate arm's run has no verdict, and its card shouldn't be read as one, until PR-J's J2 pairs it with `current`;
- resume after a killed run (deferred until qualification runs exist).

A candidate whose harbor task didn't record it has no backfill path, by design. Re-run it instead.

### Tests
CI's `evals-tests.yml` runs `pytest evals/harbor/tests`. Locally, in a clean env with Harbor v0.26.0, litellm 1.106.6, SDK 0.168.0 and
pytest 8.4.2: **356 passed, 49 skipped, about 19 s**.
- The 49 skips are `test_from_pr_verifier.py`, which needs GNU coreutils for `verify.sh`. They're the same skips as on main, and they
  run on CI's Ubuntu. None of them covers arms.
- Ruff 0.15.0 is clean.

**The golden (`test_harbor_job_golden.py`, `fixtures/harbor-job-single.json`):**
- It pins the single run: Harbor's argv, the env it adds, the files written before Harbor starts, and the trial drop-ins' contents. There
  are four cases: a suite with the policy tier; skills, MCP and a variant; the no-policy-tier control; terminus-2.
- It was generated from main's code: commit `594966c` adds only the test, and its `harbor_job.py` is identical to main's `31d59a7`
  (`git diff --stat` empty). It passes in a fresh worktree at `594966c`, and after the refactor.
- Mutation probe: `-y` changed to `--yes` fails all four cases.

**`test_arms.py` (parsing, manifest, readers):**
- every refusal names the arm at fault;
- the variant default and its prefix;
- the A/A slot;
- the quota;
- the manifest round trip;
- `expand`'s order and duplicate removal;
- integrity, quality and the results writer finding each arm's trials in a two-arm volume;
- labels;
- record-trials skipping a candidate and labelling `current`.

**`test_harbor_job_arms.py` (main with a fake Harbor):**
- two arms run as two runs, and `current`'s argv equals the golden single-run argv;
- each arm has its own drop-ins and log;
- the stagger's paths: lock, exit without lock, cap, an arm that raises;
- the refusals;
- an arm that ran another model isn't recorded, while the others are;
- the shared copy workers.

**`test_harbor_job_helpers.py`:** `copy_out`, `with_candidates`, `skill_names`, `run_skills`, `harbor_build`. They had no direct tests.

### Reviews (each verdict in hand before it was counted)
| When (2026-11-23 UTC) | Reviewer | On | Verdict |
|---|---|---|---|
| first pass | verifier | PR-I's facts | 6 must-fixes (M1-M6): the layout, a single writer, per-arm outputs, the cache, tests, the timeout budget |
| first pass | plan keeper | the split | go: PR-I1/PR-I2, a run id per arm |
| first pass | coach | process | not a go until ownership was settled (it was: plan.md:230, AGENTS.md:26) |
| design v1 | M17 session | the interface | agreed, plus arm-name validation and `current` never listed |
| design v1 | verifier | the design | go on the shape; must-fix M-A (duplicates), M-B (no `--job-name`), M-C (the stagger fails, never starts anyway) |
| design v1 | plan keeper | the design | corrections: the variant prefix, the quota, refusing dataset suites, cutting record-trials; then go on v2 |
| design v2 | verifier | v2 and the golden | go on the golden; the proof suite had to be a local-task one (smoke) |
| design v2 | coach | v2 and the golden | go on the golden commit with conditions: proof from main, a mutation probe, the cap |
| code | verifier | the implementation | must-fix: a candidate as `no-policy-tier` (M1); record-trials mislabelling candidates (M2); 4 should-fixes |
| code, second pass | verifier | the fixes | go |
| code | plan keeper | scope | no creep; the plan.md edits go |
| delta 46083dc, 642aac7 | verifier | the CI fix, NO_COLOR, the proof section | code go; asked for 4 evidence wording fixes (the run vs task ids, NO_COLOR not in the proof, the cache race not exercised, no rate from 2 trials), which the lead made in 09439fb |
| merge plan | coach | steps to merge | go on the PR leaving draft and asking M17; it asked for Austin's yes before post-merge acceptance rows. The lead disagreed (these are real runs of the deployed Job, as PR-H3's oracle acceptance was, not unproven writer code), and the agent-cost run waits until after the 11:00 UTC alerts |

### Proof on the PR head (2026-11-23, harness-deployment, as cap-eval, session -27 under Austin's overnight approval; PR #178)
The PR's wheel at `48ce5ed` (`cap_kit_evals-0.1.0+a1048ce5db75`) ran as a one-time submit
(`~/.cap-dev/tmp/m16-lane/submit-arms-proof.json`):
- run `932156967529748`, which also names the output folders;
- its tasks: `harbor` is task run `732031319140691`, `integrity` is task run `234679442349192`. `jobs get-run-output` takes a task run
  id.

The lead read the numbers below from those task outputs (token-shaped strings redacted). The verifier's brief has no Databricks access,
so it didn't check them.

**Setup:**
- The wheel sat on a scratch volume, `cap_images.scratch_m16_arms`. Austin's account can create volumes only in `cap_images`; cap-eval
  already holds schema-wide `USE_SCHEMA` and `READ_VOLUME` there, so no grant was made.
- The output went to `harbor_runs` as `precheck-arms-932156967529748`, the precheck convention for runs with no table rows.
- The submit had two tasks, Harbor and the integrity scan, and **no table write**: no `--results-table`, no `--table`, no MLflow task.

**The run** (`suites/smoke.yaml`, `cap-fix-median`, agent `oracle`, 1 attempt, `n_concurrent` 2, `arms=[{"name": "b"}]`):

| | current | b |
|---|---|---|
| Run | `precheck-arms-932156967529748` | `precheck-arms-932156967529748-b` |
| Variant | as shipped | `arm:b` |
| Job folder | `2026-11-23__08-13-45` | `2026-11-23__08-13-51` (started about 6 s later, once current's `lock.json` existed) |
| Harbor time | 107 s | 70 s (they ran at the same time) |
| Reward | 1 | 1 |
| Errors and retries | 0 errored trials, 0 retries | 0, 0 |
| Copy to the volume | 15 files in 2 s | 15 files in 2 s |

- The harbor task took 214 s, and 4 s to set up.
- The manifest `precheck-arms-932156967529748.arms.json` reads back as schema 1, with both arms, their run ids and variants, and distinct
  digests.
- **The integrity task, print-only, expanded the comparison to both arms** (one row each, `no_trajectory`, as an oracle trial has none).
  That's the manifest path on Databricks.
- Sandbox 429 and healthcheck errors: none observed, in 2 trials (0 errored trials, 0 retries). That isn't a rate.
- **Not exercised on Databricks: the registry-cache race the stagger guards against.** `cap-fix-median` is a local task, which Harbor
  doesn't cache, so the arms never shared a download. Only the fake-Harbor tests cover that path. Registry suites stay refused with arms
  until a two-arm run on one is measured.
- One finding: the printed log tail carried Harbor's colour codes. The fix (logged arms run with `NO_COLOR=1`; a single run is
  unchanged) is in `642aac7`, after the proof wheel, so it's unit-tested only. The post-merge two-arm oracle runs it.

**Cleanup:**
- The scratch volume was deleted, and a read afterwards gives "does not exist".
- For the roughly 7 minutes it existed (about 08:10 to 08:17 UTC), cap-trial could also read it, since it holds `READ_VOLUME` on
  `cap_images`. It held only this wheel: the kit's eval code and its own tasks' solutions. No kit Job ran in that window, checked with
  `jobs list-runs` over every `cap-*` Job: today's canary (`cap-harbor-regression` run `283276857437889`) ran from 07:00:06 to
  08:09:14 UTC, ending before the volume existed, and no other `cap-*` run started today after it.
- The `precheck-arms-*` folders and the manifest stay in `harbor_runs` under the precheck convention. They have no table rows, and
  nothing records `precheck-*` folders.

**The plans** on the PR (bundles CI, 46083dc):
- core, admin and telemetry 0/0/0;
- evals 0 to add, 6 to change, 0 to delete: the six Jobs' wheel, the three harbor Jobs' `--kit-commit`, and the regression Job's `arms`.
- Terraform not triggered.

**After merge:** the acceptance runs in docs/plan.md M16 PR-I, through the deployed Job.

### After merge (2026-11-23; #178 merged as `86dd51b` at 14:40 UTC, with the M17 session's yes)
**The deploy:** bundles.yml run 45196752741. evals deployed 0/6/0, then the required re-plan read 0/0/0 in all four bundles. Terraform
wasn't triggered. The deployed regression Job has the `arms` parameter, and its harbor task passes `--arms`.

**Acceptance through the deployed Job**, both runs as cap-eval (the Job's `run_as`):

| Run | What | Result |
|---|---|---|
| 40320093888521 | Two-arm oracle on `suites/smoke.yaml`, `arms=[{"name": "b"}]`; no tokens | Run state SUCCESS (14:43:59 to 14:50:18); both trials succeeded (one task, two arms). `job-40320093888521` (`current`, as shipped) and `job-40320093888521-b` (variant `arm:b`) each hold their trial (reward 1), labelled `arm` and `comparison`. Integrity has a row for each, and there are two MLflow runs tagged `arms.arm` and `arms.comparison`. The gate judged `current` only (`no_baseline`). |
| 727174414021925 | Two arms on `../kit-tests/suites/components/release-notes.yaml`, `shipped_components=none`, variant `acceptance:pr-i1-skill` (keeping both out of as-shipped baselines). `current` had no skill; `v2` had `skills/release-notes/v2`. | Run state SUCCESS (14:57:52 to 15:28:41). **`current` passed 0 of 3; `v2` passed 3 of 3.** The three release-notes tasks are built to fail without the skill (admin-playbook.md section 6, step 2: "tasks whose verifier needs the component, so that a run without it fails"), so this shows the arms carry the skill difference. It's not a gate verdict on v2, which the gate didn't judge. The skills are recorded per arm (`[]` vs `release-notes@sha256:baaec667…`), and the variants are `acceptance:pr-i1-skill` and `acceptance:pr-i1-skill+arm:v2`. The gate judged `current` only. Cost: about 295k input and 3.4k output tokens an arm, an estimated $0.40 at list price for both. |

**The two after-merge runs in docs/plan.md's PR-I acceptance ran as specified:** a two-arm oracle run that labels every trial, and a
two-arm skill run on `release-notes`. The pre-merge items (wall time, copy time, the Sandbox error rate) are in the proof section above;
cache hits weren't exercised, as it says. Still open:
- the acceptance's model-list clause (a candidate whose model is off the published list is refused at the model check) wasn't
  exercised: no arm changed its model;
- PR-I2, the inputs zip;
- a verdict across arms, which is PR-J's J2.

## PR-J J2a: candidate arms judged against current, and the comparison table (2026-11-24, session -27)
Austin agreed to J2 on 2026-11-24. J2a is the part that needs no new baseline rules. J2b (per-task release baselines, must-match
segments and `accepted.yaml`) comes next, designed with the M17 session, because `accepted.yaml` sits beside their PR-11 template. The
design and its review are in `~/.cap-dev/tmp/m16-lane/pr-j2a-design.md` (rev 2).

### What changed
- `gate.py`'s main body moved into `judge(a, spark, mlflow, F)`, which gates one run and returns its report (9086cd7; no behaviour
  change, all 495 tests passed unchanged).
- **Candidates judged against current** (ab6702d). After the gate judges a run as before, it finds the run's candidate arms
  (`labels.comparison` equal to its run ID). It judges each one against it with the same ladder and the suite profile's margin, as a
  named baseline, so slice 0's must-match fields apply: the suite digest, harness, reasoning effort and Harbor version. Model,
  variant, skills, MCP servers and policy are what's under test, so they're noted, not refused. Each candidate gets its own
  `harbor_gate_results` row and MLflow tags. The regression alert reads as-shipped runs only (`variant IS NULL`), so a candidate's
  `regression` pages no one. The dashboard groups by slot, variant included, so candidates show as their own slots, as calibration
  variants have since #78.
- **The comparison table**, in the gate's output and on every arm's MLflow run (`gate/comparison.json`, `.md`). Per arm: PASS / FAIL /
  ERR, pass@1 with its 95% interval over tasks, the change against current (current's against its own baseline) with its interval,
  pass^k, the MDE, $ per pass, p50 / p95 trial minutes and the rung.
- **$ per pass** prices every trial's tokens by type at `evals/harbor/prices.yaml` (data only, per destination model), fallbacks
  included, over the counted passes. PASS and FAIL count the trials the gate counts (valid, with a reward, no fallback); ERR and
  fallback trials are shown apart. The usage view has no cache-write count, so cache writes are priced as uncached input, which reads
  low for a model whose cache writes cost more. An arm with any unpriced trial shows "unknown", never a partial sum or $0, and an arm
  with no passes shows "no passes". The file holds only the fitted Codex row (`gpt-6-1-sol`, fitted in m15-calibration.md, `kind:
  fitted`; with cache writes at the input rate it reads below that fit). Austin, 2026-11-24: "don't ship list price", so the
  Claude services have no row, and their cost shows as unknown until an admin adds a cited price. Prices load before anything is
  written, so a malformed file stops the task before current's row.
- **The provisional pick:** among the arms whose own card isn't Broken or Worse and that passed something, the cheapest that's Safe
  against the best one. Safe means no drop beyond the margin, no hack, and no stable task broken by the profile's anchors. It's
  offered only when the suite has a margin, every arm is complete and priced, and all share the suite digest and Harbor version.
  It's labelled provisional until PR-K's model-downgrade row passes, and it's never applied.
- **A/A:** an arm with current's model, skills, MCP servers, policy and harness version is labelled A/A in the table. It measures noise,
  and never counts toward PR-K's A/A row.
- **Print-only previews the real run:** each candidate takes current's verdict from this task's own result, not from MLflow, so an
  incomplete current makes its candidates incomplete in both modes. A candidate the gate can't judge, such as one with no MLflow run,
  is listed under the table as not judged, and current's verdict stands.
- **Waiting:** each arm waits for its gateway rows until the same deadline, the last trial's end plus `--wait-minutes`, so arms don't
  add up to more than one wait.

### Tests
`evals/harbor/tests/test_gate_arms.py`:
- pricing by token type, and unknown for an unpriced model, a missing count or no destination;
- PASS / FAIL / ERR, p50 / p95 and $ per pass, with one unknown price making the arm's cost unknown;
- finding a comparison's candidates;
- the pick: the cheapest Safe arm wins, and a Worse arm is listed as not safe. There's no pick without a margin, with an unknown cost,
  an incomplete arm, a different suite digest or Harbor version, or one arm alone;
- the table's order (current first), unknown costs, and no pick line when nothing is offered;
- end to end through `gate.main` on the fake Spark: a two-arm print-only run judges both arms, names the candidate's baseline
  (current), prints the table, and writes nothing.
The fake Spark gained `==`, `!=`, `distinct`, a writer, an MLflow `start_run` context and a results table whose columns are read from
`eval_results.tf` (so the write path also checks every key is a column), and the fake usage rows `cache_tokens`, which the real view
has. End to end:
- the real write path writes a row and tags per arm and the table on both arms' MLflow runs;
- an incomplete current makes its candidate incomplete in print-only;
- a candidate with no MLflow run is listed and current's row stands;
- an arm with current's setup is labelled A/A.
Mutation probes, each dropping one guard: the pick taking Broken arms, passless arms, no in-memory verdicts, no skip on error,
catching every error instead of `NotJudged`, no A/A, no fallback split, a partial cost, and a negative uncached count each fail a
test. 508 tests pass; ruff is clean. The verifier's re-check (43bf716): all nine fixed. Its one new point, that the candidate skip
caught every `RuntimeError`, is fixed: only `NotJudged` (no trials, or no MLflow run, raised before anything is written for the arm) is
skipped, and any other error fails the task.

### The verifier's review (2026-11-24)
Nine findings, all taken:
- the pick ignored each arm's own card (a Broken or hacked arm could be picked or be the best);
- print-only didn't preview the real run when current was incomplete;
- PASS and FAIL counted fallback trials that pass@1 drops;
- the write path had no test;
- a candidate without an MLflow run failed the task after current was written;
- zero passes showed as an unknown cost;
- the Codex row was labelled `measured` although it can't reproduce its fit here;
- kit-admin overstated what a candidate's difference isolates;
- the design's A/A label wasn't built.
Two design items were dropped, not built: a per-arm config digest (the named-baseline must-match fields and the A/A comparison cover
it), and a dashboard variant filter (the dashboard already groups by slot, variant included).

### Proof on Databricks (2026-11-24, harness-deployment, session -27)
1. **A two-arm run through the deployed regression Job** (run `542576943546020`, 04:27 to 04:58 UTC):
   - setup: `suite=../kit-tests/suites/customer.yaml` (21 from-pr tasks), 1 attempt, `variant=proof:j2a`, `n_concurrent=8`, and
     `arms=[{"name": "fast", "model": "anthropic/<catalog>.cap_gateway.coding_fast"}]`;
   - every task SUCCESS; harbor 18 minutes, gate 10;
   - both arms passed 21 of 21: `coding_default` averaged 2.2 minutes a trial, `coding_fast` 3.4.
   This suite doesn't separate the two models, as the m6 ablation found. So the 5-attempt run the design planned was skipped: it
   would repeat these numbers. PR-K's model-downgrade row needs a harder suite.
2. **J2a's gate on it, print-only**, from the branch's wheel in a scratch folder under the evals bundle root (permissions read first:
   cap-eval CAN_READ, cap-ci CAN_MANAGE, `admins` CAN_MANAGE; deleted afterwards).
   - The first attempt (run `445279733067047`, wheel at 2ff5a83) failed after judging current. Spark refuses `distinct` over the MAP
     column `labels` (`UNSUPPORTED_FEATURE.SET_OPERATION_ON_MAP_TYPE`), which the fake Spark had allowed. Fixed in 5002850: the query
     selects `labels['comparison']` as a string. The fake's `distinct` now refuses MAP columns, and with it the old code fails 6 tests.
   - The second attempt (run `405508721401770`, wheel at 5002850): SUCCESS, nothing written:

| Arm | Model | PASS / FAIL / ERR | pass@1 [95%] | Δ [95%] | pass^k | MDE | $ per pass | p50 / p95 min | Rung |
|---|---|---|---|---|---|---|---|---|---|
| current | coding_default | 21 / 0 / 0 | 100% [100%, 100%] | - | 100% (k=1) | - | unknown | 2.0 / 3.6 | incomplete (`no_baseline`: the first `proof:j2a` run) |
| fast | coding_fast | 21 / 0 / 0 | 100% [100%, 100%] | +0% [+0%, +0%] vs current | 100% (k=1) | 0% | unknown | 2.8 / 4.7 | no_breakage |

   "no pick: no margin set in the suite's profile". The cost is unknown because `prices.yaml` has no Claude row. The candidate was
   judged against current as its named baseline: `no_detectable_change`, while current read `no_baseline`.
