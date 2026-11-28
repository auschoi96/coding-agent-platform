In `evals/harbor/gate.py`, a canary pass (an agent passing an impossible task named in the suite profile's `canaries`) is currently checked after `Incomplete`, meaning a run with no baseline or trial gaps reads `incomplete` instead of `broken`, and could even be selected as a baseline.

Update `evals/harbor/gate.py`:
1. **Verdict ladder (`ladder()`):**
   - Check canary passes **first**, above `Incomplete` (`gaps`, `no_baseline`, fewer than 2 shared tasks). If a canary passed and there are also gaps/no baseline, return rung `"broken"` with the canary reasons followed by the gap reasons.
   - Store only the Broken causes in `card["broken"]` (never gap reasons), and set `card.broken` from `card["broken"]` (or `"no"` when not broken).
   - When `nonzero == 0`, phrase the sign-flip reason as `"no task differs"` instead of `"only 0 tasks differ"`.
   - When the rung is above Worse (`not_tested`, `incomplete`, `broken`), set `card.worse` to `"not reached: <rung> came first (...)"` instead of `"not shown"`.
2. **Never a baseline:**
   - Add `suite_profile(code_dir, suite)` and `canary_passes(rows, code_dir) -> dict[str, list[str]]`, determining per run which canaries of its own suite's profile had a passing trial (`reward >= 1`).
   - Refuse any `accepted.yaml` run that passed a canary (raising `ValueError` before any write).
   - In `named_baseline_notes()`, add a gap if a named baseline run (or an arm's `current`) passed a canary.
   - In the rolling baseline rule, exclude any earlier run whose trials passed a canary, regardless of its stored verdict tag.
3. **Unchecked-canary warning:** When `judge()` runs without `--code-dir` on a `.yaml` suite, append a reason noting that the suite's profile wasn't read so canaries go unchecked.

The repository is in /app.
