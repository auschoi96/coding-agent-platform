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
- **Why the `400` happened** (one in 18 `coding_fast` trials over the two suites) is only partly known. Checked later the same day from the usage rows,
  a direct call and the trial's Claude Code log:
  - **The request shape is refused, not the service.** Direct calls to both `coding_fast` and `coding_default` with `thinking: {type: "enabled", budget_tokens: 1024}`
    return the trial's exact text; `thinking: {type: "adaptive"}` with `output_config.effort` succeeds on both.
  - **The dead trial's requests.** Session `e489279b`: `200`, `200` (213 + 634 = 847 output tokens, Harbor's count), then `400` on requests 3, 4 and 5.
  - **Other eval `400`s: cause unknown** (corrected 2026-11-02; an earlier version of this bullet read them as the same error, healed). On 2026-11-02 the eval
    requester had 16 more sessions with one `400` each (10 `coding_default`, 6 `coding_fast`), all on request 1 or 2 and all ending on a `200`. Their error text
    is not recorded anywhere checked: the usage table has none, and Claude Code's stream output and session files hold no trace of a retried API error (searched
    in the 24 trials of the two regression runs, which hold 12 of the 16 sessions). So they may be this error or another one; `m2-claude-tiers.md` already has unexplained `400`s on default-image trials.
  - **The fallback ran.** Two of the dead trial's three `400` rows name `claude-haiku-4-5` as the destination, the fallback that `bundles/core` configures for `coding_fast`.
  - **Not found:** why Claude Code sent the `enabled` shape. The trial ran Claude Code 2.1.312. In the 2.1.314
    binary, read but not run, the `ANTHROPIC_DEFAULT_*_MODEL_SUPPORTED_CAPABILITIES` variables are skipped for first-party and gateway providers, so they look
    inapplicable as a fix.
  - **Option, not tried:** Harbor's top-level `retry` (`max_retries`, `include_exceptions`; default 0 retries, `harbor/models/job/config.py@c23909f`) in the suite
    file. It matches exception class names (`UnknownApiError` here), not messages, so it would retry every API error, not only this one.
- **One harness.** Only Claude Code ran in this round. Codex was added later the same day (`m6-codex-harbor.md`; second round below).
- **Harbor's `cost_usd`** (1.54, 2.94, 2.30 and 2.00 USD for the four runs, in table order) comes from Claude Code's own cost and is wrong for org model IDs;
  use `cap_obs.gateway_cost_daily` for spend. It was not read for these runs.
- **Judges and traces.** The reward feedback was attached by the Job's `rewards` task; no MLflow judge was run on these traces.

## Second round: 5 attempts per task (2026-11-02, evening)
Same suite, three cells, one run each. `cap-harbor-regression` for the two Claude cells, `cap-harbor-codex` for Codex (`reasoning_effort` medium).

| Model service (harness) | Run | `code-from-image` | `financial-document-processor` | Errors | Input tokens (cached) | Output tokens |
|---|---|---|---|---|---|---|
| `coding_default` (Claude Code) | `772021928969954` | **5 of 5** | **5 of 5** | 0 | 2,248,034 (1,765,447) | 24,995 |
| `coding_fast` (Claude Code) | `459324560228795` | **4 of 4** | **3 of 5** | 1: `DeadlineExceeded` on a `code-from-image` trial, no reward | 1,604,357 (1,218,577) | 47,961 |
| `coding_codex` (Codex) | `918683935475747` | **5 of 5** | **5 of 5** | 0 | 2,305,286 (2,060,191) | 15,988 |

**Both rounds together**, counting only trials that ran:
- `coding_default`: 16 of 16.
- `coding_fast`: `code-from-image` 7 of 7, `financial-document-processor` 4 of 7. Two more trials errored: the `thinking.type` 400 and the `DeadlineExceeded`.
- `coding_codex`: 12 of 12 (the first Codex run had one attempt per task).

**What changes.**
- **`financial-document-processor` still separates `coding_fast`** from the other two: 4 of 7 against 8 of 8 (default) and 6 of 6 (Codex).
- **The suite is now saturated for `coding_default` and `coding_codex`.** It can't rank those two against each other; that needs harder tasks.
- **The `DeadlineExceeded` error was not looked into.** Unlike the 400 (scored 0), that trial got no reward at all; read `n_errors` either way.
- **Still small.** One run per cell, no intervals, one harness per model. Cost was not read (`cap_obs.gateway_cost_daily`).

