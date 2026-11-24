# M16 PR-K: the validation matrix

Design: `~/.cap-dev/tmp/m16-lane/pr-k-design.md`. Plan: `docs/plan.md` M16, "PR-K, the validation matrix".
- Expected verdicts are committed here before any run. A failing row changes the design, not the threshold.
- **Austin, 2026-11-24:**
  - "simulate it and move on": no row waits for nights;
  - the launch script is his to run;
  - row 4 passes on No breakage;
  - the simulated A/A counts;
  - row 9 runs: "no go ahead with it".
- The plan keeper's review of rev 1 is in: go with changes.
  - Row 1's pass criterion widened.
  - Row 2's margin rule is reported, not applied.
  - The canary goes in its own suite.
  - `os._exit(0)` is a row (row 10).
  - Row 4 reuses release-notes v1, m7's description rewording.

**Every Job run carries a `validation:pr-k-*` variant,** so none joins an as-shipped slot or becomes a baseline. Their trials are
real eval rows in `harbor_trials`, like the acceptance runs, started by Austin.

The named baseline for the calibrated rows is the 2026-11-24 nightly `job-153772150966277`: as shipped, Safe, 50 of 50 valid.

## Expectations (committed before the runs)

| # | Row | Run | Expected | The row fails if |
|---|---|---|---|---|
| 1 | **A/A** | simulated: the 9 recorded as-shipped Claude Code calibrated runs, re-gated in J2b's proof 1 (6 Safe, 3 `no_baseline`), and the replay (2,000 simulated 14-night watches: 1.1% of unchanged nights read Worse). Live: `validation:pr-k-aa` on calibrated, 5 attempts, as shipped, named against the nightly | none of them Worse or Broken. The live run reads Safe, Inconclusive or No breakage | the live run reads Worse or Broken (a 1.1% chance by the replay), or isn't a valid comparison |
| 2 | **Model downgrade** | `validation:pr-k-fast`: calibrated, 5 attempts, `model` `coding_fast` (Haiku 5.5), named against the nightly (Sonnet 5.5) | **Worse or Broken.** Reported: the measured drop G; the plan's "margin at half the gap" is Austin's separate call, not applied here | it reads Inconclusive or better: fewer than 5 tasks differ and the drop is under 0.10. Then the suite is too easy for this model pair, and the design needs a harder suite |
| 3 | **Broken component** | `validation:pr-k-components`: release-notes, 5 attempts, `shipped_components=none`, current `skills/release-notes/v2`; arm `broken` (`evals/kit-tests/fixtures/skills/release-notes-broken`) | `broken`: **Broken** (v2's tasks stable, every broken trial failing), as m7's `job-501839832991196` read `regression` with all 3 stable tasks broken | anything but Broken |
| 4 | **Neutral rewording** | the same run, arm `reworded` (`skills/release-notes/v1`: m7 found v1's description rewording does as well as v2 with bundled skills off) | **No breakage**: the component suite has no margin (accepted by Austin) | Worse, Broken or Incomplete |
| 6 | **Absent MCP server** | `validation:pr-k-mcp`: mcp-sql, 5 attempts, `shipped_components=none`, current `mcp_servers=system.ai.dbsql`; arm `nomcp` (no server). This tests removal, not an outage | `nomcp`: **Broken** (m7: dbsql 1.0, without it 0) | anything but Broken |
| 7 | **Crashing drop-in** | a one-time submit as cap-eval of the harbor and gate tasks: calibrated, 2 attempts, `--developer-settings` holding dev's drop-ins plus one malformed JSON file, `validation:pr-k-crash`, named against the nightly | **Broken**: every trial `NonZeroAgentExitCodeError`, which Harbor v0.26.0 grades with a valid reward (`error_policy.py:99-101`), so reward 0, and the anchors fail 2 of 2 | the trials are excluded instead (another error class), so it reads Incomplete. Then the crash rate needs its own rung |
| 9 | **Docker-vs-Sandbox parity** | local, in Colima: Harbor's Docker environment, oracle and nop on the 10 calibrated tasks | per task, the same reward as on Databricks Sandboxes: oracle 1 and nop 0 | any task scores differently. Each difference is explained here |

Rows 5 (bloated context), 8 (canary) and 10 (`os._exit(0)` planted) need PR-K0's fixtures and canary rule in the deployed wheel. Their
expectations are committed with PR-K0, before their runs.

## Results
