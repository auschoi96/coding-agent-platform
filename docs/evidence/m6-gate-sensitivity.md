# Evidence: does the regression gate catch a real regression? (2026-11-04)

A canary on a suite every model passes proves the eval pipeline runs, not that the gate would notice a worse model. So the gate got a
known-bad and a known-good run against the same baseline, and its verdicts were checked against what it should say.

## Setup
- **Suite:** `suites/ablation.yaml` (two tasks with prebuilt images: `code-from-image`, `financial-document-processor`), the one suite
  where the fast model has failed before (`m6-l2-ablation.md`), 5 attempts per task, Claude Code with the standard tier.
- **Baseline** (`baseline_run_ids`): the two `coding_default` ablation runs, `job-176848272008675` and `job-772021928969954`: 16 of 16
  valid trials passed, so both tasks are stable (at least 3 baseline trials, all passed).
- **Known-bad:** `580206949318290`, the same Job on `coding_fast` (Claude Haiku 5.5): a weaker model, as a model downgrade or a bad
  routing change would give.
- **Known-good:** `438238029893706`, `coding_default` again.

## Result
| Run | `code-from-image` | `financial-document-processor` | Verdict | Reason | pass@1 vs baseline (95% interval) | MDE |
|---|---|---|---|---|---|---|
| Known-bad (`coding_fast`) | 5 / 5 | 3 / 5 | `regression` | stable task failed: `financial-document-processor` | 0.8 vs 1.0 (−60.4% to +12.1%) | 51.1% |
| Known-good (`coding_default`) | 5 / 5 | 5 / 5 | `no_detectable_change` | | 1.0 vs 1.0 (−20.7% to +18.0%) | 29.4% |

Every trial was valid and had its gateway rows before the verdict (`trials_without_gateway_rows` 0).

## What it shows
- **The gate caught the downgrade, through the stable-task rule only.** A task that passed every baseline trial failed 2 of 5, which the
  rule flags (2 or more failures). The statistical arm saw a 20-point drop but its interval still included 0: with two tasks the minimum
  detectable effect is about 50 points. The known-good run stayed `no_detectable_change`, so this pair produced no false alarm.
- **What the statistical arm can see depends on the suite**, from the gate's own rows (`harbor_gate_results`, MDE at 95%):

  | Suite | Tasks | Trials per run | MDE |
  |---|---|---|---|
  | `ablation` | 2 | 10 | 29% to 51% |
  | `regression` (the canary's default) | 4 | 20 | 26% (the 2026-11-04 canary) |
  | `customer` (21 from-pr tasks) | 21 | 63 | 16.5% |

  So on the shipped suites the gate is a tripwire for breakage, not a meter for small regressions: a drop smaller than the MDE gets
  through unless it breaks a stable task. More tasks shrink the MDE (the customer suite's 21 tasks give 16.5 points); tasks that the
  current model sometimes fails make the stable-task rule blind to them, which is why harder tasks have to be added, not swapped in.
- **For adopters:** the canary's alert means "something broke", and a quiet canary doesn't mean "no regression smaller than the MDE".
  The MDE is in every gate row and on the dashboard; read it next to the verdict.

## Limits
One pair of runs on one suite: it shows the rule fires on a real model downgrade and stays quiet on a rerun; it doesn't estimate the
false-positive rate (the phase 3 exit asks for at least 5 baseline runs for that).
