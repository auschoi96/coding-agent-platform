In `evals/harbor/gate.py`, the `Worse` rung of `ladder()` currently triggers whenever the 95% t-interval is wholly below 0, regardless of how few tasks differ or how small the drop is. On suites where a few low-pass-rate tasks fluctuate together, this creates false-positive `Worse` verdicts on unchanged nights.

Update `ladder()` in `evals/harbor/gate.py`:
- Keep the sign-flip rule unchanged.
- For the 95% t-interval rule (when the interval is wholly below 0), only return `"worse"` when either:
  - at least 5 tasks differ, or
  - the pass@1 drop is at least the suite's `margin` (defaulting to `0.10` when `margin` is unset), allowing for floating-point tolerance.
- A smaller drop on fewer than 5 differing tasks must fall through to the remaining ladder rungs (`no_breakage`, `inconclusive`, or `safe`).

The repository is in /app.
