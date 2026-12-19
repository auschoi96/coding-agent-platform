# Your own eval tasks, from your merged pull requests

The kit's default suite (`suites/calibrated.yaml`) is 10 public Terminal-Bench 2.0 tasks, calibrated to show change in both directions on both harnesses
(`docs/evidence/m15-calibration.md`). Public tasks are general and may be in the models' training data, and at 10 tasks the starter suite
acts as a breakage and large-drop canary (anchor failures, harness crashes, trajectory hacks, and large drops) rather than a small-shift detector
or routine Safe certifier; **Inconclusive** is a common reading on unchanged 10-task runs. To compare
harnesses, models and policies on work that looks like yours, build tasks from your own repository's history. To have your coding agent
guide you through all of it, ask it to use the `kit-admin` skill's eval setup (`.agents/skills/kit-admin/evals.md`). That covers which
work types count and how much, a source for each, the oracle and nop checks, calibration, the suite's profile and the environment's `eval_suite`. This page covers
one source, your merged pull requests. Each merged pull request that fixed a bug or added a feature, and came with tests, becomes one task:
- **the agent** gets your repository just before the pull request (no history) and an issue-style description of the problem (for
  feature work, a specification of the new behavior);
- **the grader** is the pull request's own tests, run in a separate sandbox the agent can't touch. It scores 0 if the agent changed the
  test setup around them (test helpers, data, and the language's setup files: `conftest.py` and other Python start-up hooks, or `package.json` and the test runner's config for JavaScript and TypeScript), and records that as `integrity` 0;
- **the check that the task measures something:** the pull request's own diff must score 1 (the oracle) and doing nothing must score 0
  (the null agent), on Databricks, before the task counts.

The kit's own dev tests this with 21 tasks from a public stand-in, `more-itertools/more-itertools` (MIT), in
`evals/kit-tests/tasks/more-itertools/` and the suite `evals/kit-tests/suites/customer.yaml`. These examples are available in the
source checkout and the optional development archive. Standard releases omit `evals/kit-tests`. Your own tasks go in `evals/harbor/tasks/<repo>/` and your suite in
`evals/harbor/suites/`, which every environment's wheel carries.

## What you need
- A repository with tests that run in a few minutes on Ubuntu 24.04 without network, credentials or services.
- 20 or more merged pull requests that changed code and tests together — sized to the gain you actually expect to detect. In simulations
  against the shipped gate (defining **power** as the Better-verdict rate under a true gain; all sizing figures below are **simulated**):
  - **10–20 point gain (recommended first measurement):** an end-to-end planned suite at **36 tasks** reaches **92.4%** simulated approval
    rate for a +10-point gain, and at **46 tasks** on `customer_mix`, simulated power is **97.4%** for +10 points (`even`), **87.4%** for
    +15 points (`hard_only`), and **95.6%** for +20 points (`mixed_tradeoff`).
  - **5-point even gain:** at **110 tasks**, simulated power is **90.0%** on `customer_mix`, **81.8%** on `live_mix`, and **99.8%** on
    `mostly_easy`; at **46 tasks**, simulated power is **53.2%** on `customer_mix` and **82.5%** on `mostly_easy` (and **30.5%** at **20 tasks**
    on `mostly_easy`).
  - **Smaller suites (< 20 tasks):** catch anchor breakages and large drops only (the minimum detectable effect is reported with every verdict,
    and Safe verdicts with fewer than 5 informative tasks never support a value claim).
- A coding agent on a developer machine (any harness `ug` launches), a clone of your repository and of this one, and the Harbor CLI
  at the Jobs' pin for `harbor lint` (install command in `docs/admin-playbook.md`, "Nightly canary, and runs after a change").

## Make the tasks
Ask your coding agent to follow `evals/harbor/skills/task-from-pr/SKILL.md`, for example: "Read
evals/harbor/skills/task-from-pr/SKILL.md and make tasks from these merged pull requests of github.com/acme/billing: 812, 840, 877."
For each pull request the skill:
1. checks that it fits: a fix with tests, a reviewable diff, no new dependencies, offline tests;
2. checks it in a scratch clone: the pull request's tests fail at the base commit and pass with its diff;
3. writes `evals/harbor/tasks/<repo>/pr-<number>/` from `evals/harbor/task-template/from-pr/`, with an instruction that describes the
   problem without quoting the tests or the fix;
4. lints it (`HARBOR_TELEMETRY=0 harbor lint <task dir>`).

Read every `instruction.md` before you merge: it must read like an issue someone filed, must not give away the fix or the test names, and must include an `## Interface` section for every new name and exact message string the hidden tests assert (in the kit's own calibration, 13 of 20 tasks were impossible to pass solely because those interface details were omitted).

## Private repositories
The template downloads a source archive of the base commit at build time, which works for public repositories only. For a private
repository, don't put credentials in a task. Use one of these instead:
- **A snapshot in the task.** Put `git archive <base sha>` output under `environment/repo/` and replace the download with `COPY repo/ /app/`.
  The task carries your source code, so keep the eval repository as private as the source.
- **A prebuilt image per base commit.** Push it to Artifact Registry, set `[environment] docker_image` in `task.toml`, and derive its
  `-sandbox` copy with `evals/harbor/sandbox-image/Dockerfile` (`.github/workflows/sandbox-images.yml`). Build `/opt/cap-base.sha256` and
  `/opt/cap-base` into it the way the template's Dockerfile does: the verifier's integrity check and quality export need them. Versions can't be deleted, so push only
  reviewed images.
- **A shared base image with per-task snapshots.** Put the runtime and pinned dependencies in one `FROM <owner>/<name>:<tag>` base image, derive and push its `-sandbox` copy to the image schema once, and keep each task's `environment/Dockerfile` to a short overlay (`COPY` the snapshot, `git init`, `/opt/cap-base`). When `image_schema` is set and `force_build` is false, a task whose `Dockerfile` uses `FROM <owner>/<name>:<tag>` (with no `docker_image`) boots from `<image_schema>.<owner-name>:<tag>-sandbox` and fails as `sandbox_failed` if that copy isn't pushed; a single-name (`ubuntu:24.04`, `python:3.12`) or digest-pinned (`@sha256:...`) base still replays on Ubuntu 24.04.

## Prove each task, then use it
Add the tasks to a suite file, merge, and run the eval Job twice from `bundles/evals`, in the cap-ci terminal with your values loaded
(quickstart step 3 writes `$KIT_OUT/bundle-vars/`):
```
(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle run cap_harbor_regression -t kit --params suite=suites/<name>.yaml,agent=oracle,attempts=1)
(cd bundles/evals && . "$KIT_OUT/bundle-vars/evals.env" && databricks bundle run cap_harbor_regression -t kit --params suite=suites/<name>.yaml,agent=nop,attempts=1)
```
Every task must score 1 with the oracle and 0 with nop; fix or drop the ones that don't. Then run a real agent once, read the transcripts
of the failures, and make the suite the canary's: set `eval_suite: "suites/<name>.yaml"` under `bundles.evals` in the environment's `kit.yaml`, which
the Jobs use for the nightly run and the runs after a change (Claude Code only while Codex evals are paused). Keep the suite file versioned: the gate compares runs
only within the same set of tasks (the suite digest), so adding or changing a task starts a new baseline.

## Uploading tasks vs. repository and change-set paths
The Command Center's task upload and proof flow uses UTF-8 text base files under `environment/base/` and
the from-session `environment/Dockerfile` (single-stage `ubuntu:24.04` with no network fetch or package install).
Keep the kit's `tests/verify.sh` and `tests/run_tests.py` together and byte-identical to the supplied template.
The standard pair lives in `evals/harbor/task-template/from-session/`. Studio also supplies a versioned pair in
`evals/harbor/task-template/studio-observation-v1/` for tests with unavailable report-only evidence.

### Recover saved Studio tests

Open the saved design and review and lock its criteria. Studio checks the current user's files. A matching
task name and metric map cannot establish that an old check still reflects the current goal. Compare the
instructions, examples and pass rules. If an older test skips a check, Studio can propose a separate copy for
simple conditional cases. Expand the changes and check which inputs trigger each one. A zero balance, for
example, may be a valid measurement. Leave the original in place and request a new draft if the rule is unclear.

Choose the reviewed copies, check which cases need model credits, then confirm the selection. Keep the page
open while the remaining cases are drafted. A copy uses no model credits. If a save is interrupted, reopen
the study and check for already saved copies. Verification is a separate action. Each changed task needs a
fresh proof and checksum. Review its installation before using it for an evaluation.

### Fix a failed verification

Reopen the saved study in chat. Studio checks the run for each saved test and shows failures above the
case list. A failed proof means the test has not demonstrated that it can distinguish the example answers.
It is too early to draw a conclusion about your agent. If a request was interrupted, choose **Check
verification** to look up the existing runs. A missing or ambiguous result needs investigation before a retry.

1. Choose **Fix** next to the failed case. From Manual setup at Step 7, choose **Review verification in chat**.
2. Correct the sample files or example answers. For simple unquoted CSVs, Studio can flag field counts
   that differ from the header. Suggested values come from other rows. Verify their meaning, especially
   if inconsistent data is part of the test. Review the changed lines and choose **Save corrected copy**.
3. Choose **Verify** for the corrected case. This uses Sandbox compute without calling a model. A change
   to the instructions, grader or metrics requires a separate design review. The previous files and
   original verification history remain associated with their original checksums.
4. Once every case passes, review the combined installation proposal. Approval and evaluation remain
   separate decisions. Reopening the page never submits a new verification or installs a benchmark.

Staged files are temporary. The daily cleanup can remove a package once its newest file is 24 hours old.
Reopening a study or checking a run does not extend that window.

### Unavailable evidence

Use assertions for required outputs and incorrect values. A report-only metric can have a dedicated test
that raises `MissingObservation` from `cap_observation` when there is no way to observe it. Studio supplies
the matching verifier. Use a separate test ID for each such measurement. Never use a framework skip.
If one component is unavailable, the whole report-only metric is unmeasured for that attempt.

For this verifier, the reference must demonstrate every metric. An empty or weak answer must fail an
executed required assertion and a gating metric. A broken test cannot establish that the grader works.
In ordinary trials, a required grader error leaves the result incomplete. A completed assertion
that rejects the agent's output counts as a failure.
Review coverage alongside the score. The kit counts measured zeros and excludes missing observations from
the metric mean. Harbor's raw `result.json` can count a missing key as zero. For runs with explicit absences,
see `observation-coverage.json` in MLflow for observed means by task and checksum. Use the kit gate for suite
comparisons.

### Repository tasks

**From-PR tasks** do not fit that uploader shape (they clone or archive a repository, or carry custom Dockerfiles or runners). Add from-PR tasks through one of two governed paths instead:
- **Repository path:** commit the tasks under `evals/harbor/tasks/<repo>/` and the suite under `evals/harbor/suites/<name>.yaml`, then deploy `bundles/evals` so the eval wheel carries them.
- **Change-set path:** stage the task and suite files in a governed change set (`cap_ops/changes/<id>`) and plan, approve, and apply it in the Command Center.

## Privacy note for session-based intake (`cap_traces.agent_turns`)
When you ingest example sessions from workspace traces (`source_kind=agent_turns`, or `source_kind=session_review` which reads `cap_traces.agent_turns`), the stored example can carry the developer's loaded context. `cap_traces.agent_turns.prompt` concatenates every user-role text part after the previous assistant reply (truncated to 4,000 characters), so the first turn of a Claude Code session can include `<system-reminder>` blocks such as `CLAUDE.md` text, the developer's name and email, and loaded memory. Credential redaction removes tokens and secrets, not personal data or workspace instructions. For example sessions that should not carry developer context, upload a conversation-only file instead of pulling directly from `cap_traces.agent_turns`.

## Known limits
- Public pull requests may be in a model's training data, so the stand-in tasks can overstate what a model does on code it has never seen.
  Your own private history doesn't have this problem.
- Sandboxes don't restrict network egress (gap 48), so an agent could look up a public project's fix online. The integrity checks
  are meant to catch that.
- A pass is each expected test reported passed by the verifier's own runner, not the test command's exit code, and an added module
  can't stand in for the standard library, unittest, or pytest and what it loads when imported: the real one loads. What stays open:
  the tests run in the same process as the agent's code, and so would an added module named like another installed package that the
  tests or pytest load while they run (none of pytest's did in the kit's check), so code written to forge the runner's results
  (rather than exit early or shadow a module) isn't ruled out by the verifier. The eval Jobs' trajectory scan and integrity review are the check there.
- A test that fails or is skipped with the pull request's own change (an expected failure, say) isn't among the ids a pass needs, so
  an agent's change to it doesn't count either way.
- A repository whose own top-level module is named like a standard one (a `secrets.py`) can't be graded by the template's runner: the
  oracle's run shows it, and its tasks can't be made this way. Where a repository package and an installed one share a name, the
  repository's wins.
- SQL and data-pipeline changes rarely come with tests that run offline, so most of them make no task this way. Tasks graded on
  Databricks itself are planned, with the merged version's output on fixture data as the answer. Until then, cover that work with a
  component task for your SQL MCP server: copy the kit's pattern (`evals/kit-tests/tasks/components/mcp-sql`, two tasks over a fixture
  view) into `evals/harbor/tasks/components/`.
- The template's integrity rules cover Python and JavaScript or TypeScript, but its runner covers Python only (unittest and pytest), so
  a JavaScript or TypeScript task stops with "no test runner" until one is added. The kit has proved Python tasks only: bug fixes and
  feature work, from its stand-in. For JavaScript and TypeScript, the eval Jobs' trajectory scan doesn't know the test runners' skip markers
  (`it.skip`, `describe.skip`, `test.todo`, `xit`), and the quality task counts their test files as code.

## Offline MCP replay cassettes (30-day retention)

Recorded MCP replay cassettes in `<catalog>.cap_evals.mcp_cassettes` expire after 30 days and are deleted automatically by the daily `cap-benchmark-retention` Job; replay runs refuse to start on an expired cassette. Only tools explicitly listed by the suite owner in `<suite>.profile.yaml`'s `mcp_read_only_tools` (`<service-slug>.<tool>`, plain ASCII identifiers `^[A-Za-z0-9][A-Za-z0-9._-]*$` and `^[A-Za-z0-9_][A-Za-z0-9_-]*$`, max 256 chars, no whitespace/`..`/duplicates) qualify for recording; because arguments are redacted and PII-scrubbed before hashing, replay collapses calls that differ only in redacted text (for example, two queries differing only by an email address hit the same recording). To re-record, submit a one-time Databricks `python_wheel_task` run of `cap_kit_evals` (`entry_point: run`) running as `cap-eval` with a serverless environment containing the `cap_kit_evals` wheel and `detect-secrets==1.5.0` (the extractor fails closed if `detect-secrets` is absent) and parameters `["evals/harbor/cap_harbor/mcp_extract.py", "--view", "<catalog>.cap_traces.agent_mcp_calls", "--session-id", "<session_id>", "--profile", "@kit/evals/harbor/envs/<env>/suites/<name>.profile.yaml", "--allowed-services", "<service_list>", "--requesters", "<requester_allowlist>", "--cassettes-dir", "/Volumes/<catalog>/cap_evals/mcp_cassettes"]`, update `mcp_cassette_sha256` in `task.toml`, and re-run the baseline against the new hash. In this release, no Databricks Job wraps the extractor, so on a deployed install it is run manually via one-time wheel submit as `cap-eval`, and live gateway-span extraction has not yet been exercised end-to-end against live MCP `tools/call` spans. The live-escape check (`escape_rows=0`) has not been validated against live MCP `tools/call` traffic on any workspace. Until the deliberate-escape trial below passes, treat `escape_rows=0` as unverified. The method name the check filters on, `tools/call`, is the spelling the gateway usage table records; the check itself has not been run against such a row.

**Required first-use check before a cassette suite's baseline counts toward Approve:** after recording the first cassette, run a scratch task in which the agent makes one deliberate live `tools/call` to a replayed server. Pass condition: the gate reads `live_escape` with `escape_rows` >= 1, and a clean replay run reads `escape_rows=0` (not `na`). Only after that check passes does the suite's first baseline count toward Approve.

After a cassette expires (`cassette_expired`), previously recorded gate rows and their labels remain readable; only re-running the suite needs a fresh cassette. On replay divergence, the 25% absolute unmatched cap (`max_arm_unmatched=0.25`) applies unconditionally without the 5-trial floor, so small runs with high unmatched rates (for example, 3 trials with 1 unmatched call) intentionally read `divergent` (Incomplete). A replay run in which no trial made any MCP call reads `mcp_escape_unchecked` because an empty `agent_mcp_calls` view is indistinguishable from span lag (mixed runs with at least one non-empty trial read clean); `mcp_escape_unchecked` (`escape_rows=na`) means either the gateway request logs or the `agent_mcp_calls` view had not yet caught up (any detected live escape still wins with its exact `escape_rows` count).
