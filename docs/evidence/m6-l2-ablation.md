# Evidence: L2 model ablation on the Harbor Job (2026-11-02)

First M6 step: run the existing eval Job (`bundles/evals`, Job `245528746290177`, as `cap-eval`) with each of the two org model services as the model,
Claude Code as the harness, 3 attempts per task. No code changed; the Job's `model`, `suite` and `attempts` parameters did it. Four runs, one
per cell, started with `databricks jobs run-now` and the Job parameters.

## Results
| Suite | Model service | Trials | Reward 1.0 | Time | Input tokens (cached) | Output tokens |
|---|---|---|---|---|---|---|
| `regression` (hello-world, cap-fix-median, fix-git, large-scale-text-editing) | `coding_default` | 12 | **12** | 658 s | 893,966 (778,484) | 10,672 |
| `regression` | `coding_fast` | 12 | **12** | 779 s | 1,435,439 (1,276,768) | 45,139 |
| `ablation` (code-from-image, financial-document-processor) | `coding_default` | 6 | **6** | 317 s | 1,375,721 (1,156,578) | 13,950 |
| `ablation` | `coding_fast` | 6 | **4** (1 harness error, 1 failed task) | 323 s | 899,778 (738,920) | 24,939 |

Runs: regression `47822441320067` (default) and `938411637123248` (fast); ablation `176848272008675` (default) and `826878462635680` (fast).
Times are the Job's Harbor step as Harbor reports it (`harbor exit 0 after …s`, trials in parallel: `n_concurrent` 4 for regression, 6 for ablation).

## What it shows
- **`suites/regression.yaml` is a smoke suite, not an ablation suite.** Both models passed every trial, so reward cannot tell them apart. The only
  differences were tokens and time: `coding_fast` used 1.6 times the input tokens and 4.2 times the output tokens for the same result.
- **`suites/ablation.yaml` (new) separates them.** It holds the two Terminal-Bench 2.0 tasks that have prebuilt `-sandbox` images and that
  neither model had been run on before (they were only checked with the oracle). `coding_default` passed 6 of 6. `coding_fast` passed `code-from-image` 3 of 3 and
  `financial-document-processor` 1 of 3.
- **One of the two `coding_fast` misses is not a task failure.** Trial `financial-document-processor__ddoaN6S` stopped after 6.5 s of model time
  and 847 output tokens: Claude Code exited with an upstream error whose text ends "...this model. Use `thinking.type.adaptive` and
  `output_config.effort` to control thinking behavior." Harbor recorded it as `UnknownApiError` and reward 0. The other miss (`adkotw5`) ran to
  completion (397,079 input tokens, 9,586 output tokens) and failed the verifier, so that one is a model result.
  Counted strictly, `coding_fast` is 4 of 6; counting only trials that ran, 4 of 5.
- **A scorer must separate errored trials from failed ones.** Harbor gives both reward 0. Any gate or comparison built on the reward has to read
  `n_errors` and `exception_info` too, or a configuration fault will look like a weaker model.

## What it does not show
- **Sample size.** Three attempts per task, one run per cell, no intervals. `coding_default` against `coding_fast` on
  `financial-document-processor` (3 of 3 against 1 of 3, or 1 of 2) is a lead, not a measurement.
- **Why the `400` happened** (one in 18 `coding_fast` trials over the two suites) is not known. The error text names a thinking setting, not the model. The
  gateway's usage row for it (status and destination model) had not reached the usage table when this was written.
- **One harness.** Only Claude Code ran. `harbor_job.py` sets Anthropic and Claude OpenTelemetry settings only, so Codex needs a code change.
- **Harbor's `cost_usd`** (1.54, 2.94, 2.30 and 2.00 USD for the four runs, in table order) comes from Claude Code's own cost and is wrong for org model IDs;
  use `cap_obs.gateway_cost_daily` for spend. It was not read for these runs.
- **Judges and traces.** The reward feedback was attached by the Job's `rewards` task; no MLflow judge was run on these traces.
