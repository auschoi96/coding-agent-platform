Two issues affect multi-arm comparisons in `evals/harbor/gate.py` on fresh environments or when a few trials hit an unpriced fallback model:
1. **Partial pricing:** In an arm comparison, `cost_per_pass` currently turns `"unknown"` for an entire arm if even one trial touched a fallback or unpriced model.
   - Compute arm cost only over valid, non-fallback trials (the same set the gate judges on).
   - Within that set, compute `$ per pass` over the trials whose models are all priced in `prices.yaml`, excluding unpriced trials from both the cost numerator and passing-trial denominator.
   - Return `"unknown"` only when zero valid non-fallback trials can be priced (never `$0`, never silently drop trials). When priced trials exist with zero passing trials overall, report `"no passes"`; when passing trials exist overall but all passing trials were unpriced (zero priced passes), report `"no priced passes"` with the left-out note.
   - Record every left-out trial's count and reason (e.g. `<model> has no price`) both in the markdown table cell (`$X.XX (N trial[s] left out: <reason>)`) and in `gate/comparison.json` (per-row `cost_priced`, `cost_left_out`, `cost_left_out_reason`, and top-level `cost_left_out`).
   - In `pick()`, require at least 80% cost coverage (`cost_priced / (cost_priced + cost_left_out) >= 0.8`) for an arm before using its `$ per pass` to rank arms by cost; otherwise return no pick with `why` explaining `"<arm>'s cost covers only N of M valid trials (<reason>)"`.
2. **`pick()` with `current` having no historical baseline:** On a fresh variant or first comparison run, `current` is judged `incomplete` solely because `no_baseline` is true, which causes `pick()` to refuse with `"an arm is incomplete"`.
   - Treat `current` as the comparison reference: allow `current` through `pick()` when its only incompleteness is `no_baseline`, provided `current` itself passes validity checks (valid-trial bar / no gaps, at least 2 valid tasks, no hack or canary pass, no harness-failure rung).
   - Any other failure or incompleteness on `current` (gaps, too few valid trials/tasks, hack, canary pass, harness failure) must still block the pick with its reason (e.g., `"current is broken: <reason>"`). Candidates still require their own rung against `current`.

The repository is in /app.
