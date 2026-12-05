# WP0.6 plan record and value frame (Release W train, worktree wip/relx-plan-record)

## What was built
- Plan record per value suite (`plan_suite`): measure, claim, margin and rationale, effect, attempts, power, alpha, sizing seed, sample seed, frame (USER sessions on `started_at`, with its bounds), checker and judge versions (null), and the sizing (planned tasks, planned detection chance, curve, stand-in flag, calibration count).
- Two hashes: the draw hash covers the pre-registered fields only (it is the draw row's `pre_registration_digest`); the launch hash adds the sizing.
- Gate: `card.plan_check` = `ok:<achieved>/<planned>` | `short:<achieved>/<planned>` | `mismatch:<fields>` | `none`. `card.planned_power` stays the planned detection chance (the record's chance at its planned task count).
- Group rule (Python `measurement_group.py`, app `shared/measurement-group.ts`): any mismatch refuses approval; a short run carries a note that the planned chance is an upper bound.
- Value adoption requires a plan record (refused otherwise, naming the planner flags); a Safe-claim record has no target gain.
- `plan_safe` emits a Safe-claim record; `plan_guard` does not (guards aren't value suites).
- Frame: value_sample's population is sessions whose first request (`started_at`) is in `[start, end)`; the draw row records `window_start`/`window_end` (new TF columns); `end` must be at least 60 minutes old. Online review keeps its `last_request_at` window.

## What was run, on what
- Laptop, worktree `~/.cap-dev/tmp/wt-relx-plan-record`, synthetic tests only, no workspace calls.
- Planner CLI on the stand-in pool WL93 (labelled preview, `preview_only: true`), with `--sample-seed wp06-cli-seed --frame-start 2026-12-01T00:00:00Z --frame-end 2026-12-02T00:00:00Z`:
  - `--job decide`: n=46, planned detection chance 0.819, digest equals the record's draw hash, record verifies after a JSON round trip, no `plan_record` in profile fields (preview). Re-run on the final tree: the same n and chance, and the record verifies.
  - `--job safe`: n=12, planned chance 0.777, claim `safe`, digest equals the draw hash, record verifies, no `target_gain` in profile fields.
- Tests (synthetic): plan_suite WP0.6 (8, including the Safe-claim record), session_review frame and window (4), adopt (29 in the module, including the record refusal, the Safe no-target-gain case and the draw-mismatch cases), gate labels and end-to-end row write (3), group rule (14 in the module), app vitest on the three touched files (117: measurement-group, page-sql-contract, input-edits, including the profile-key parity check against ops `PROFILE_KEYS`), ruff (clean), `pnpm typecheck` (exit 0), `pnpm lint` (0 errors; 8 pre-existing warnings in untouched files), terraform fmt and validate (before this round; the TF file has not changed since), ops profile-key pin (1 passed in the last run).
- Full `evals/harbor/tests`: before the owner decisions, 1616 passed, 65 skipped, 0 failed (`~/.cap-dev/tmp/wp06-full-evals-tests-final.log`); after them, 1618 passed, 65 skipped, 0 failed (`~/.cap-dev/tmp/wp06-full-evals-tests-r2.log`); on the final tree, after the TS input-edits change and the detection-curve format change, 1618 passed, 65 skipped, 0 failed (`~/.cap-dev/tmp/wp06-full-evals-tests-r3.log`).
- The detection curve in the record is a list of `{tasks, chance}` objects, not pairs: the app's YAML renderer refuses nested arrays.

## What it shows
- The draw hash is the same for the stand-in preview and for a plan made from counts (the old digest changed with the counts), and each hash covers the fields the design says it covers.
- Mismatched claim, margin, attempts, seed, frame or record refuse; a short run is reported as short with the planned chance as its upper bound.
- A draw made under another plan (different digest, seed or window) is refused at adopt.
- A session first requested inside the window stays in the frame and the population digest when its last request moves past `end`.

## What it does not show
- Synthetic data only. No real pilot counts, no real trials table, no measured detection chance.
- The Spark frame expression is not executed by any test: `population_condition` is run against dict rows with a stand-in `F`.
- The TF column add is not applied to any live table; the draw writer refuses rows until it is.
- The judge is exercised end to end only through the fake-Spark harness in `test_gate.py`, not against real tables.
- The launch hash is not bound to trial rows: a profile edited consistently after launch is caught only through the draw hash at adopt.
- E9 linked-verdict approve (`server/changes.ts`) does not read `card.plan_check`.
- The TS group rule carries the short note's data (`planCheck`) but no caveat text; the client component is unchanged.

## Assumed, not run
- The Spark frame filter on `cap_obs.agent_sessions` (value_sample mode).
- The `window_start`/`window_end` column add on `cap_evals.value_sample_draws` (apply path).
- The judge's `card.plan_check` write against real `harbor_trials`/usage tables.
- The planner's sizing at real counts (step 9 of the pilot runbook) and the Safe-claim path at real counts.
