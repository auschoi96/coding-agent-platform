In `evals/harbor/gate.py`, the `Worse` rung of `ladder()` currently triggers whenever the 95% t-interval is wholly below 0 (`stats["ci_high"] < 0`), regardless of how few tasks differ or how small the drop is. On suites where a few low-pass-rate tasks fluctuate together, this creates false-positive `Worse` verdicts on unchanged nights.

Update `ladder()` in `evals/harbor/gate.py`:
- Define `BIG_DROP = 0.10`.
- Keep the sign-flip half unchanged (`nonzero >= 5 and p < ALPHA`).
- For the t-interval half (`stats["ci_high"] < 0`), only return `"worse"` when EITHER:
  - at least 5 tasks differ (`nonzero >= 5`), OR
  - the pass@1 drop is at least the suite's `margin` (or `BIG_DROP` = `0.10` when `margin is None`), with a small floating-point tolerance (`stats["delta"] <= -(margin if margin is not None else BIG_DROP) + 1e-9`).
- A smaller drop on fewer than 5 differing tasks must fall through to the remaining ladder rungs (`no_breakage`, `inconclusive`, or `safe`).

The repository is in /app.
