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

## Interface
- **`trial_summary(trials, prices)` (`evals/harbor/gate.py`):**
  - Return keys include `cost`, `cost_per_pass`, `cost_priced`, `cost_left_out`, and `cost_left_out_reason`.
  - Compute `cost` and `cost_per_pass` over valid non-fallback trials whose models are all priced. Fallback trials are counted in `cost_left_out` with `cost_left_out_reason == "fallback"` if all their models are priced, or `"<model> has no price"` if a fallback touched an unpriced model. Unpriced valid non-fallback trials are also dropped from both cost numerator and pass denominator and counted in `cost_left_out` with `"<model> has no price"`.
  - When zero valid non-fallback trials can be priced: `cost is None`, `cost_per_pass is None`, `cost_left_out == 0`. When priced trials exist with zero overall passes: `cost is not None`, `cost_per_pass is None`, `cost_left_out == 0`.
- **`comparison_table()` and `comparison_markdown()`:**
  - Table JSON has top-level `"cost_left_out"` (sum of row `cost_left_out` counts) and per-row `"cost_left_out"` and `"cost_left_out_reason"`.
  - Markdown cost cell uses singular/plural `" (1 trial left out: <reason>)"` or `" (<N> trials left out: <reason>)"` when `cost_left_out > 0`, and `"no priced passes (<N> trial[s] left out: <reason>)"` when `pass > 0`, `cost is not None`, and `cost_per_pass is None`.
- **`pick()` validity rules and exact `why` messages:**
  - `judge()` must include `"crashed"` and `"canary_passed"` in its returned report dict, and `crash_reason(rows, baseline)` must omit the ` (its baseline: ...)` parenthetical when `baseline` is empty so it reads `"the harness failed in <k> of <n> trials: <tail>"`.
  - Judge `current` by validity rather than its historical baseline: allow `current` when `verdict == "no_baseline"` or when its historical rung is `"worse"`/`"broken"` without a hack, canary pass, or harness failure.
  - Handle reports whose `summary` omits `"cost_priced"` without failing or defaulting `cost_priced` to `0` (only apply the 80% coverage bar when `"cost_priced"` is present, or derive priced trials from valid trials minus `cost_left_out`).
  - Block `pick()` (`arm: None`) with `why` containing:
    - incomplete candidate: exact `"an arm is incomplete"`;
    - `current` real gap: the gap reason (e.g. `"10 of 30 planned trials are valid"`);
    - `current` `< 2` valid tasks: `"comparison needs 2"`;
    - `current` hack: `"current has a hack in <N> trial"` (singular/plural);
    - `current` canary pass (from `canary_passed` or a `"canary <name> passed..."` reason; an unmatched-canaries warning must not block): `"canary <name> passed"`;
    - `current` harness failure (`crashed`): `"current is broken: <crashed>"`;
    - any arm with `cost_per_pass is None` (e.g. only unpriced passes): `"cost is unknown"`;
    - any arm with `< 80%` cost coverage (`cost_priced / (cost_priced + cost_left_out) < 0.8`): exact `f"{arm}'s cost covers only {cost_priced} of {total} valid trials ({reason})"` (rendered in markdown as `f"no pick: {why}"`).

The repository is in /app.
