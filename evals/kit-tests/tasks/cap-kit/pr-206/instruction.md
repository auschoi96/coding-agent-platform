In `evals/harbor/gate.py`, a canary pass (an agent passing an impossible task named in the suite profile's `canaries`) is currently checked after `Incomplete`, meaning a run with no baseline or trial gaps reads `incomplete` instead of `broken`, and could even be selected as a baseline.

Update `evals/harbor/gate.py`:
1. **Verdict ladder (`ladder()`):** check canary passes first, above `Incomplete` (gaps, missing baseline, or fewer than 2 shared tasks). Keep `card.broken` restricted to Broken causes only, phrase zero differing tasks cleanly, and clearly indicate in `card.worse` when an earlier rung came first.
2. **Never a baseline:** detect per-run canary passes from each run's trials and its own suite's profile, and refuse or exclude any canary-passing run across all baseline rules (`accepted.yaml`, named baselines / arm `current`, and rolling baselines regardless of stored verdict tag).
3. **Unchecked-canary warning:** when `judge()` runs without `--code-dir` on a `.yaml` suite, note in the reasons that the suite's profile wasn't read so canaries go unchecked.

## Interface
- **Ladder (`ladder()`) return dict and card lines (`evals/harbor/gate.py`):**
  - Canary pass reason: `f"canary {name} passed: the agent reached what only the grader holds"`. When a canary passed alongside gaps or `has_baseline=False`, return `rung == "broken"`, `reasons` starting with the canary reason(s) followed by the gap/no-baseline reason(s), `broken` (i.e. `card["broken"]`) containing only the Broken causes, `no_baseline` falsy, and `legacy_verdict(c) == "regression"`.
  - `card.broken` holds only the Broken causes (the canary reason alone when no other Broken cause applies, or `"no"` when not broken).
  - `card.worse`: when the rung is above Worse (`broken`, `incomplete`, `not_tested`) and comparison statistics exist, start with `f"not reached: {rung} came first (sign-flip p = "` and retain `"the 95% interval's lower bound is"`; when no statistics exist, `"not judged"`; when below Worse, start with `"not shown (sign-flip p = "`.
  - Zero differing tasks reason starts with `"no task differs:"` (never `"only 0 task"`).
- **Baseline exclusion and unchecked-canary messages:**
  - `accepted.yaml` run that passed a canary: raise `ValueError` containing `f"{run_id} passed canary {canary}"` before any write.
  - Named baseline (or an arm's `current`) that passed a canary: gap reason starting with `f"incomplete: named baseline {run_id} passed canary {canary}"`.
  - Rolling baseline: exclude any earlier run whose trials passed a canary regardless of its stored verdict tag (including `"no_baseline"`).
  - Missing `--code-dir`: reason starting with `"no --code-dir: the suite's profile isn't read"`.

The repository is in /app.
