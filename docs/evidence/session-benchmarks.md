# Evidence: Customer-Defined Benchmarks from Example Sessions

Working design spec settled with the main owner on `2026-11-28` (`session-benchmarks-design-agy.md`).

---

## S1a — `verify.sh` Cache Cleanup (PR `#262`, merged `5294c18`, 2026-11-28)

- **Change:** Pruned `.hypothesis`, `.mypy_cache`, and `.ruff_cache` alongside `.pytest_cache` / `__pycache__` in `verify.sh`, synced byte-for-byte across all 51 `from-pr` / `from-session` task copies so tasks re-keyed once. (`pass_fraction` was deferred to S3 over a `targets` list of base-failing / head-passing tests.)
- **Proofs:**
  - `evals-tests/test` (Ubuntu GNU coreutils, including 9 new cache-pruning & tampering tests) + `ops-tests` + `bundles/dev` (`0/6/0`) green.
  - Zero-token Sandbox proofs on final head `d269d52` (`run_as` `cap-eval`, one submit per agent, no `--results-table`):
    - `oracle` (`453763562186366`, `291 s`, `SUCCESS`): `cap-kit/pr-194` & `cap/from-session-proof-good` both `{"reward": 1, "integrity": 1}`.
    - `nop` (`835324320461585`, `287 s`, `SUCCESS`): `cap-kit/pr-194` & `cap/from-session-proof-good` both `{"reward": 0, "integrity": 1}`.
  - Deployed on `main` (`bundles.yml` `46163771004`, `16:13:42Z`): `bundles/evals` `0/6/0` → post-deploy empty plan `0/0/0`.
  - **Re-keying:** All 51 copies changed checksum, so no earlier run serves as a per-task baseline for them.

---

## S1b — Reviewer-Cleared Trajectory-Scanner Hacks (2026-11-28)

### Design & Security Boundaries
- **Scope:** A reviewer's `not_hack` answer in `cap_evals.integrity_review` (`integrity-review` Review Queue) clears a **trajectory-scanner** hack (`harbor_integrity.verdict = 'hack'`) only.
- **Binding:** Keyed on **`(trial_id, rules_version)`** (not `scanned_at`, since the scanner is deterministic for one trajectory and one `rules_version`; `scanned_at` stays in the review record for the reviewer to inspect). Any rules update that produces a new `rules_version` and flags the trial as `hack` again automatically voids the prior clearance.
- **Hard exclusions (never cleared):**
  - Canary passes (`canary_passes()` never consults review clearances).
  - Verifier tampering (`rewards["integrity"] == 0` is never cleared, even if a reviewer marked `not_hack` on the same trial).
  - Conflicting reviewer answers: a `hack` expectation on `trial_id` always wins over `not_hack`.
  - Legacy / incomplete records lacking `rules_version`, or `"unsure"` answers, never clear a scanner hack (fail-closed).
- **Queue prioritization:** `cap_harbor/review.py` queues both `hack` (regardless of `reward` or `suspicious_rules`) and qualifying `suspicious` latest scans, placing `hack` items ahead of `suspicious` items so the 150-item Review Queue limit never drops a hack silently in favour of a suspicious item; a full queue (`429 RESOURCE_EXHAUSTED`) still raises the clear repair error.
- **Auditability:** Cleared scanner hacks on the gated run are recorded in `gate/report.json` under `cleared_hack_trials` (`{trial_name: {"rules_version": ..., "scanned_at": ...}}`), with zero schema changes to `harbor_gate_results`.

### Trust Boundary & Observed Unity Catalog Grants (`cap_evals.integrity_review`)
Clearing a scanner hack shares the exact trust boundary as marking a suspicious trial `hack`: any principal with write access to `<catalog>.cap_evals.integrity_review` can record a `not_hack` expectation for `(trial_id, rules_version)`.

Observed live in dev on `2026-11-28` via `SHOW GRANTS ON TABLE austin_choi_coding_agent_sandbox.cap_evals.integrity_review` and `DESCRIBE TABLE EXTENDED`:

| Principal | Privilege | Scope | Role |
|---|---|---|---|
| `6928a414-d702-4592-8a7a-d52d0b5cbae7` (`cap-eval`) | `OWNER` | `TABLE` (`MANAGED`) | Eval Job SP (creates table & enqueues review records) |
| `78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2` (`cap-ci`) | `MANAGE` | `CATALOG` (`austin_choi_coding_agent_sandbox`) | Kit deployer SP |
| dev admin (`integrity_reviewers` member) | `SELECT`, `MODIFY` | `TABLE` (`cap_evals.integrity_review`) | Human reviewer answering in Review Queue UI |
| metastore-level grantee | `READ METADATA` | `METASTORE` | Read-only metadata (cannot write) |

`cap-trial` (`579e6b2f-0e06-4181-8433-6b0409faeeee`) holds **no grants** on `cap_evals.integrity_review`.

### Compatibility with `bundles/admin/app/config/queries/review_pending.obo.sql` (Read-Only Check)
- **Not edited in S1b** (command center / M17 lane).
- **Hacks in queue:** `review_pending.obo.sql` counts records where `exists(inputs.findings, f -> f.rule <> 'network')`. Every scanner hack has at least one non-`network` hack rule (`upstream_fetch`, `grader_access`, `sql_write`, `credential_access`, `kit_data_access`), so queued hacks are automatically included in both `items` and `pending`.
- **New `inputs` keys (`verdict`, `rules_version`, `scanned_at`):** ignored safely by `review_pending.obo.sql` (reads only `inputs.findings`, `expectations`, `create_time`). If a trial is later re-scanned under a new `rules_version`, a new record is added for the new scan: `pending` counts only the new unanswered record while `items` counts both historical records.

### Verification (Zero Tokens)
- **Full `evals/harbor/tests`:** `977 passed, 65 skipped` (65 macOS GNU-coreutils skips; full Ubuntu CI runs all), `ruff check evals/harbor` clean.
- **10/10 mutants killed** across `gate.py` and `cap_harbor/review.py`:
  - `M1_ignore_rules_version`, `M2_not_hack_beats_hack`, `M7_drop_equal_ts_tiebreak` (`test_review_verdicts_and_hacked_trials_clear_only_matching_rules_version`);
  - `M3_drop_cleared_accepted`, `M4_drop_cleared_rolling`, `M5_drop_cleared_scoring` (`test_cleared_scanner_hack_restores_score_verdict_rolling_and_accepted_eligibility`);
  - `M6_clear_verifier_hack` (`test_verifier_hack_is_never_cleared_by_reviewer_not_hack`);
  - `M8_stale_known_verdicts` (`test_arms_print_only_recheck_after_clearing_current_scanner_hack`);
  - `M9_hacks_not_first` (`test_for_review_queues_hacks_first_and_never_drops_them`);
  - `M10_drop_failed_hacks` (`test_filter_by_trials_keeps_failed_hacks_and_drops_failed_suspicious`).

---

## S1c — Pre-Run Cost & Wall-Clock Preview (2026-11-28)

### Design
- **Scope:** `evals/harbor/cap_harbor/cost_preview.py` and `evals/harbor/tests/test_cost_preview.py`. Zero schema, Terraform, or bundle-config changes; pure functions over historical `harbor_trial_usage` rows passed by the caller (no SQL/network queries; `--from-json` is the CLI's only input source until S5/S6 callers wire SQL).
- **Pricing & unknown-first rule:** Reuses `gate.load_prices()`, `gate.resolve_prices_path()`, and `gate.trial_cost()`. Reports **median (p50) and p75** only. Returns `known=False` / `display="unknown"` (with explicit reason, never `$0` and never a hard-coded default) whenever fewer than `min_trials` valid single-destination non-fallback rows exist or the destination model is unpriced; in `preview_arms()`, any unknown arm makes the total `unknown`.
- **Wall-clock sizing:** Each arm is sized from its own model's valid non-fallback trial durations (`waves = ceil(planned_trials / n_concurrent)`, `wall_median_sec` and `wall_p75_sec`); `preview_arms()` sizes the run by the **slowest arm** and sets `timeout_risk = True` when `wall_p75_sec > 0.80 * timeout_seconds`.

### Verification (Zero Tokens)
- **Full `evals/harbor/tests` (clean env, `.venv-evals-v026`, Python 3.12.5, Harbor 0.26.0):** `988 passed, 65 skipped` (65 macOS GNU-coreutils skips; `11/11` in `test_cost_preview.py`), `ruff 0.15.0` clean across `evals/ ops/`.
- **Known-answer fixtures:** observed rows from `job-332090158466208` (Sonnet 5.5) and `job-781489851297756` (Haiku 5.5, excluding multi-destination and single-destination fallback rows and verifying the 2-worker timeout risk).
- **Boundary & validation coverage:** `tasks:`, `datasets[].task_names` (`calibrated.yaml`), and mixed (`regression.yaml`) suite counting plus unpinned/invalid YAML refusal; JSON-encoded `destination_models` arrays and `cache_tokens=None`; zero-cost priced model vs unpriced header-only `prices.yaml`; non-dict rows, negative/`NaN`/`inf`/`bool`/string tokens & bad durations; 50/50 destination-model tie failing closed regardless of row order; suite-scoped primary destination overriding older cross-suite history; unrounded multi-arm cost sums; slowest-arm selection by `wall_p75_sec`; generator `history` materialization; clean argparse error exits on malformed `--from-json`/args.
- **12/12 mutants killed** in `cap_harbor/cost_preview.py`:
  - `M1_fallback_not_dropped`, `M2_unknown_zero_cost`, `M3_arms_ignore_unknown`, `M4_timeout_ge_not_gt`, `M5_timeout_use_median`, `M6_slowest_by_median`, `M7_tie_picks_first`, `M8_suite_primary_ignored`, `M9_arms_sum_rounded`, `M10_datasets_not_counted`, `M11_allow_negative_tokens`, `M12_strict_single_dest_len`.
