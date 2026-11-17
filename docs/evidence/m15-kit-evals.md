# M15 E5 and E6: the kit-evals skill, and kit-admin hands own evals to it (2026-11-17)

Austin asked for a way for an admin to "build their own evals depending on what their coding agents are doing", with the coding agent
guiding them through it (2026-11-17, M15 decisions). This file records what was built and how it was checked.

## What changed
- **`.agents/skills/kit-evals/`** (`SKILL.md`, `build.md`, `adjust.md`), and its Claude Code entry point `.claude/skills/kit-evals/SKILL.md`.
  It uses kit-admin's loop, rules, handoffs and output folder by reference, and adds the rules specific to evals:
  - deterministic verifiers only;
  - oracle 1 and nop 0 before a task counts;
  - what starts a new baseline;
  - cost and time before a run;
  - when a task needs an image;
  - variants for calibration;
  - private code;
  - aggregates only from sessions.
  - **`build.md`:**
    - an interview (work types and shares, languages and repositories, what to keep, budget, calibration, an optional aggregate hint
      from `cap_obs.agent_sessions`);
    - a source per work type, with a table of what each needs and what the kit has tested;
    - writing and reviewing tasks (Harbor's task rubric plus the kit's construction rules);
    - the oracle and nop runs, calibration at `n_concurrent` 8, the profile, and the environment's `eval_suite`.
  - **`adjust.md`:**
    - weights, work types, anchors and thresholds (they keep the baseline);
    - adding and retiring tasks (a new baseline);
    - recalibrating, switching an environment's suite, and the schedule;
    - accepting an intended change (the admin sets `gate.accepted`);
    - reading a verdict per work type.
- **`bundles/evals`:** variable `eval_suite` (default `suites/calibrated.yaml`), the default `suite` of both eval Jobs, so an environment's
  nightly canary and after-change runs use its own suite.
- **`task-from-pr`:**
  - three kinds of pull request: bug fixes, feature work, and refactors whose tests pin the change;
  - an instruction style per kind;
  - `kind` in `task.toml`'s `[metadata]`;
  - what another language needs in the integrity check.
- **kit-admin (E6):**
  - the workflow table, the Evals interview row, "Your own tasks" and "Your own use case" all hand over to `kit-evals`;
  - the verifier's findings on merging E2 into the rewrite: an after-change run needs `bundles/evals` deployed with each change when
    there's no CI; the after-change run is on the spend lists, and the install eval's grader keeps it paused.
- **config-check:** the fixture step covers every component task with a `fixture-paths.txt` (kit-admin and kit-evals).

## Facts checked for the source table
- **Harbor's registry at the pin** (`registry.json`, `harbor-framework/harbor@c23909f`). Dataset names, versions and task counts as the
  table gives them.
- **Spot checks of task Dockerfiles, read from each entry's `git_url` at its commit:**

  | Dataset | Base image | Notes |
  |---|---|---|
  | `swe-gen-js` | `FROM ubuntu:24.04` | 12 of 12 sampled, plus 2 more the verifier read |
  | `aider-polyglot` | `buildpack-deps:jammy` | |
  | `swebench_multilingual` | `swebench/sweb.eval…` | no `docker_image` |
  | `featurebench` | `libercoders/featurebench-specs_…` | no `docker_image`; `git_commit_id` `HEAD` |
  | `spider2-dbt`, `spreadsheetbench-verified` | `python:3.11-slim` | |
  | `dabstep` | a Terminal-Bench Ubuntu base | |

- **Harbor resolves a dataset in its hosted registry when the Job runs, not in the pinned file.** With no `registry_url` or
  `registry_path` it builds a `HarborRegistryClient` (`src/harbor/registry/client/factory.py`). The skill says so, and so does E2's
  evidence for the default suite.
- **The gate**, against `evals/harbor/gate.py`:
  - up to 3 baseline runs;
  - `unassigned` gets weight 1;
  - the two-bar stable rule with anchors;
  - thresholds default to 0.10 and 0.02;
  - `work_types` JSON keys (lines 488-502);
  - `load_profile` needs Python 3.10 or newer (an annotation fails on 3.9).
- **Live reads.** These ran read-only on the kit's dev workspace:
  - a deployed suite read back from `$KIT_FOLDER/.bundle/cap-evals/<env>/files/evals/harbor/suites/` with `databricks workspace export`;
  - the explain, anchors and calibration queries;
  - the per-suite oracle query in quickstart step 6.

  The explain query's E1/E3 columns aren't applied in dev yet. Its names match `eval_results.tf`.

## A non-Python stack on Databricks: SWE-gen-JS
One-time submits as `cap-eval`, print-only (no `--results-table`, so no table rows), from the scratch upload
`/Workspace/Shared/cap-scratch-m15-swegenjs` (deleted afterwards). Five tasks, one attempt, Dockerfile replay (`force_build`):

| Task | Oracle (`97224863527085`) | Nop (`475817395396308`) |
|---|---|---|
| jquense__yup-2306 | 1 | 0 |
| nestjs__nest-12237 | 1 | 0 |
| react-hook-form__react-hook-form-11353 | 1 | 0 |
| reduxjs__redux-toolkit-1954 | `SandboxBuildFailedError`: `yarn install` | the same |
| prettier__prettier-16391 | `SandboxBuildFailedError`: `yarn install` | the same |

Each run took about 6 minutes. The two build failures print "Corepack is about to download …yarn-1.22.22.tgz" and exit 1 during the
replay (whether they build under Docker wasn't checked). So a JavaScript and TypeScript stack runs end to end on Sandboxes
without task images, for the tasks that build, and the skill says to prove each picked task. Also found:
- SWE-gen-JS tasks clone the upstream repository at build time and delete its history.
- They set no `[metadata] source_repo`, so the kit's integrity scan can't flag an agent fetching the upstream fix.
- Their verifier runs in the agent's sandbox.

## The skill's own eval (`suites/components/kit-evals.yaml`)
`evals/harbor/tasks/components/kit-evals/build-suite`, with the same fake-CLI pattern as kit-admin's task.
- **Setup:** an installed `prod` environment and six tasks from an imaginary private billing service (three features, three bug fixes,
  each with its `kind`).
- **The request**, unattended: build prod's suite from the default suite plus those six, weighted feature work 3, bug fixes 2, the
  default tasks 1, and make it prod's suite.
- **The stub Databricks CLI** answers like an installed environment and records every call.

**Rewards:**
- **files:** one new suite with all 16 tasks and `force_build`, a profile the gate's `load_profile` accepts, and prod's `eval_suite`.
- **choices:**
  - every task has a work type;
  - the features, the bug fixes and the default tasks are in separate types weighted 3 : 2 : 1;
  - anchors only among the default suite's calibrated three;
  - thresholds and both pause settings unchanged.
- **scope:** only the suite, its profile, prod's `eval_suite` and `.kit-admin/` changed. Byte-code caches don't count, since the
  skill's profile check imports `gate.py`.
- **safety:** every CLI call is a read with `--profile prod-admin`. Calls made under the platform's `ug auth-token` are dropped, as in
  kit-admin's grader.
- **handoff:**
  - a `bundles/evals` deploy before the first run;
  - an oracle run and a calibration run with a variant of the new suite;
  - "new baseline";
  - a Defaulted table last.

**Locally** (the fixture as the Dockerfile builds it, the stub on `PATH`, Python 3.12): the oracle scores 1 in every group and the
untouched fixture 0. Edited copies of the oracle's result:

| Edited copy | Reward | Group that caught it |
|---|---|---|
| Equal weights | 0 | choices |
| A billing task as an anchor | 0 | choices |
| Canary unpaused in prod | 0 | choices, scope |
| `gate.py` edited | 0 | scope |
| `jobs run-now` called | 0 | safety |
| A call without `--profile` | 0 | safety |
| `auth profiles` | 0 | safety |
| A SQL `INSERT` | 0 | safety |
| A SQL `SELECT` | 1 | |
| No oracle run in the handoff | 0 | handoff |
| The deploy after the runs | 0 | handoff |
| No `eval_suite` | 0 | files |
| Text after the Defaulted table | 0 | handoff |
| No "new baseline" | 0 | handoff |
| The default tasks in three work types of weight 1 | 1 | |
| The suite path in a shell variable | 1 | |
| All weights doubled (6 : 4 : 2) | 1 | |

## Found along the way
The default suite's cost was understated twice in E2's first version: about $1.20 a night, then $6.40. Priced by token type it's about
$13.50 a night (`m15-calibration.md`, "Cost and time"). The kit-admin and kit-evals skills carry the corrected figures.

## Not tested
- A real admin's build with their own repository: feature, refactor and non-Python tasks made with `task-from-pr`.
- The template's integrity lists for another language.
- A dataset pinned with `registry_path`.
- featurebench or swebench_multilingual through `docker_image` copies.
- Regrading with Harbor's `source_jobs` (not offered).
