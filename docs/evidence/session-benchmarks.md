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

---

## S2 — Session Intake, ATIF Converters, Storage, Delete & 30-Day Retention (2026-11-28)

### Design & Security Boundaries
- **Converters (`evals/harbor/cap_harbor/session_intake.py`):**
  - **Claude Code JSONL** (`convert_claude_code`) and **Codex rollout JSONL** (`convert_codex`) delegate directly to Harbor's private `_convert_events_to_trajectory` helpers pinned at commit `3cb627394b95d3ae605f31e0d694edf508cf4b7b` (`bundles/evals/resources/jobs.yml`). `test_session_intake.py` pins the commit and private method signatures so any Harbor bump fails loudly.
  - **MLflow 3 trace export JSON** (`convert_mlflow`), **`cap_traces.agent_turns`** rows (`convert_agent_turns`), and one-way **`cap_evals.session_review`** imports (`convert_session_review`) emit schema-validated `ATIF-v1.7` trajectories (`Trajectory.model_validate`).
- **Storage & UC grants:**
  - Managed volume `<catalog>.cap_evals.benchmark_sessions` (`bundles/core/resources/volumes.yml`, inline `cap-eval` `READ_VOLUME`/`WRITE_VOLUME` grant so volume and grant cannot race).
  - Mutable managed Delta table `<catalog>.cap_evals.benchmark_examples` (`infra/terraform/workspace/eval_results.tf`, `prevent_destroy = true`, `SELECT`/`MODIFY` to `cap-eval` only).
  - **No explicit `admins` grant:** the installing admin owns the catalog or holds `MANAGE` on it, which covers both objects (`admins` is a workspace-local group that many UC securables cannot take). Never granted to `cap-trial`, `eval_readers`, `session_reviewers`, or `transcript_readers`. Who writes UI uploads (app SP, signed-in user, or Job) is S6's decision with M17.
- **Privacy, redaction & retention boundary:**
  - **`integrity.redact()` removes credentials, not personal data.** Personal data in stored sessions is governed by Unity Catalog access control, on-demand delete, and 30-day post-adoption retention; derived tasks (S3) carry only distilled checks.
  - **On delete (`delete_example`):** deletes `<volume_root>/<example_id>/` files (idempotent), marks `active = false`, and clears `notes` and `source_session_id` to `NULL` (since free text and session IDs can hold personal data).
  - **30-day post-adoption retention (`mark_adopted`, `find_expired`, `purge_expired`):** starts when a benchmark derived from the example is adopted (`retention_expires_at = adopted_at + 30 days`).
  - **Not yet enforced in S2 (caller planned in S5/S6):** `save_example`, `mark_adopted`, `delete_example`, `find_expired`, and `purge_expired` are pure helpers in S2 — nothing writes `benchmark_examples` or enforces retention/delete live until callers land in **S5** (generation Job + scheduled retention purge) and **S6** (UI upload & on-demand delete).
  - **Delta history limit (follow-up):** Delta keeps old row versions in table history until `VACUUM` (7 days by default). A true purge requires running `VACUUM` after the retention window; this is recorded as a follow-up for `purge_expired` and intentionally not built in S2.
- **Remove-mode compatibility (`ops/cap_kit_ops/deploy.py`):** Added `databricks_sql_table.benchmark_examples` to `KEPT_IN_PLACE` beside `ci_runs` and `secret_expiry` so `cap-deploy --mode remove` removes it from state before `plan -destroy` (core's schema delete takes it cleanly without tripping `prevent_destroy`).

### Verification (Zero Tokens)
- All test fixtures in `evals/harbor/tests/test_session_intake.py` are 100% hand-built synthetic examples (zero content from `cap_traces` or real sessions).
- **Full `evals/harbor/tests` (clean env, `.venv-evals-v026`, Python 3.12.5, Harbor 0.26.0):** `995 passed, 65 skipped` (65 macOS GNU-coreutils skips; `7/7` in `test_session_intake.py`), `ruff 0.15.0` clean across `evals/ ops/`, `terraform fmt -check infra/terraform/workspace/eval_results.tf` clean.
- **Coverage:** Harbor private converter commit/signature pin (`3cb627394b95d3ae605f31e0d694edf508cf4b7b`), Claude Code single-file + `subagents/*.jsonl`, Codex rollout file + dir, 3-span OTel MLflow trace with history replay & parallel tool responses + plain span fallback, `agent_turns` mixed-offset ordering + orphan `tool_results` + `session_review` one-way import, credential redaction (values, dict keys, `notes`, `suite_goal`, `source_session_id` while confirming personal names remain unredacted), symlink-to-sibling / dangling-symlink / symlinked-root / file-at-dir refusal, partial-write cleanup, UTC normalization, delete clearing `notes` & `source_session_id`, 30-day expiry boundaries, and 1-for-1 Terraform column / grant parity.
- **12/12 mutants killed** in `cap_harbor/session_intake.py`: `M1_skip_redact_traj`, `M2_skip_redact_notes`, `M3_delete_keeps_notes`, `M4_delete_keeps_source_session_id`, `M5_delete_keeps_files`, `M6_expiry_lt_not_le`, `M7_expiry_includes_inactive`, `M8_adopt_allows_inactive`, `M9_allow_overwrite_dir`, `M10_skip_example_id_regex`, `M11_allow_sibling_symlink`, `M12_mlflow_drop_seen_obs_dedup`.

---

## S3a — Session Derivation Template, `SKILL.md`, AST Solvability Advisory & `evals.md` (2026-11-28)

### Design & Deferred `verify.sh` Decision
- **AST public-symbol advisory (`evals/harbor/cap_harbor/solvability.py`, 199 lines):** Scans `environment/base/` and `tests/hidden/` with Python `ast` over `CAP_IMPORT_ROOTS` directories from `tests/test.sh` and flags new public symbols referenced in hidden tests that do not exist in `environment/base/` and are not named in `instruction.md`. Advisory only (never blocks); also surfaced by `prove_three_point.py`'s `_template_warnings()`.
  - **Covered import forms:** `from mod import name`, `import mod` followed by `mod.name` (with or without `as`), and `import pkg.sub` followed by `pkg.sub.name` over `CAP_IMPORT_ROOTS` directories (plus tuple/list unpacking and module-level imported bindings in base modules so existing module attributes produce zero false positives).
  - **Intentionally NOT covered (owner `2026-11-28 21:38Z` scope cap):** `__init__.py` re-exports, star imports (`from mod import *`), `importlib`, `getattr`, and aliases through assignment.
- **`from-session` template & `task-from-session/SKILL.md`:** Added `[metadata] session_label` (`good`/`bad`/`partly`) and optional report-only process expectations (`expected_tools`, `expected_mcp_servers`, `token_budget_p90` — never gated; consumed in S3c), documented bad/partly session derivation and tool-and-data extension (`[environment] mcp_servers` + `/app/data/` synthetic fixtures), and added Step 3's AST solvability check.
- **`.agents/skills/kit-admin/evals.md` & `evals-reference.md`:** Updated Question 1 to Austin's exact goal-first wording + work weights (one question per reply; distinguishing use-case pass-rate goals from report-only operational goals—naming `card.costs_more`, `gate/comparison.md`, and noting latency is not shown and `card.process` waits for S3c), moved `Risk margin` to Step 4's proposal table (default `0.10` for pass-rate goals, `report only` for operational goals) alongside `Goal → how it's measured`, added a `Cost preview` command section in `evals-reference.md` (read-only `harbor_trial_usage` JSON export + `cost_preview.py --prices envs/$KIT_ENV/prices.yaml`), removed all hard-coded `$0.43`/`$4.30` cost figures from both files, and added session-label calibration alignment guidance in Step 7. (M17's `change.md`, `operate.md`, and `SKILL.md` were not touched.)
- **`verify.sh` Option B deferral (`2026-11-28 20:27Z`):** `from-session/tests/verify.sh` and `run_tests.py` remain byte-for-byte identical to `from-pr/tests/` with **no `targets` and no `pass_fraction`**. Adding `targets`-based `pass_fraction` to `verify.sh` is deferred until the next mandatory `verify.sh` change so the 14 `cap-kit` tasks keep `job-332090158466208` as their rolling baseline; `pii-detection` (S3b) writes `pass_fraction` from its own verifier.

### Verification (Zero Tokens)
- **59-task repository false-positive sweep (`test_zero_false_warnings_across_all_repo_tasks`):** **0 false warnings** across all 59 tasks with `task.toml` in `evals/` (3 `environment/base/` + `tests/hidden/` tasks: 0 warnings; 20 unpacked `cap-kit` `environment/repo.tar.gz` + `tests/hidden/` tasks: 0 false warnings and **2 genuine true-positive advisories** on `cap-kit/pr-208` where `test_integrity.py` asserts unmentioned constants `CRED_DATABRICKS` and `CRED_EXTRA`; 6 `environment/app/` tasks: 0 warnings; 30 remote-clone/canary/template tasks: 0 warnings).
- **10/10 mutants killed** in `cap_harbor/solvability.py`: `M1_word_boundary`, `M2_skip_tuple_assign`, `M3_skip_base_imports`, `M4_skip_chained_attr`, `M5_skip_private_filter`, `M6_skip_hidden_mods`, `M7_skip_import_roots`, `M8_skip_root_containment`, `M9_skip_known_symbol`, `M10_skip_instruction_check`.
- **Static checks:** `harbor lint evals/harbor/task-template/from-session` clean; `ruff 0.15.0` clean; final 4-command clean-env local gate counts recorded on the PR head.

---

## S3b — Synthetic PII-Detection Reference Task (`cap/example-pii-detection`, 2026-11-28)

### Design & Synthetic-Data Policy
- **Task (`evals/kit-tests/tasks/examples/pii-detection/`):** Reference deterministic use-case benchmark ("identify PII better with high precision and recall") with 50 synthetic JSONL records in `/app/data/records.jsonl` (28 records with 52 planted PII entities across `email`, `phone`, and Luhn-valid `card`; 22 decoy/clean records with Luhn-invalid tracking/order numbers, RFC 5737 IPs, postal zip+4 codes, and non-email tokens) plus 4 held-out synthetic records inside `/tests/ground_truth.json`.
- **100% reserved/test ranges only (stated in `README.md` and enforced by `test_pii_example.py`):** RFC 2606 `@example.invalid` / `@sub.example.invalid` emails, NANP `555-0100..555-0199` fictional phones, published Luhn-valid test card numbers (`4111...`, `4242...`, `4000...`, `5555...4444`, `5105...5100`, `3782...10005`, `3714...98431`, `6011...1117`), RFC 5737 documentation IPs, and explicitly synthetic names (`Synthetic Person NN`, `Sample Customer NN`, `Test Buyer NN`).
- **Deterministic verifier (`tests/verify_pii.py`):** Runs in `environment_mode = "separate"`, verifies `/app/data/records.jsonl` SHA-256 (`integrity = 0` on tampering), verifies `/app/findings.json` matches direct `pii_scanner.scan_records()` calls (prevents hardcoding), requires micro-averaged `recall >= 0.95`, `precision >= 0.90`, and 100% accuracy on the 4 held-out synthetic records, and writes `reward`, `integrity`, `recall`, `precision`, `f1`, and `pass_fraction` (`round(f1, 4)`) to `/logs/verifier/reward.json`.
- **Deferred companion Unity Catalog view:** No `cap_evals.eval_fixture_pii_records` view is added here because `cap/example-pii-detection` reads `/app/data/records.jsonl` offline (`mcp_servers = []`) and `cap_harbor/integrity.py`'s `KIT_TABLES` exempts only `eval_fixture_discounts`. When an MCP-wired SQL PII variant is wanted, the literal view (with grants matching `eval_fixture_discounts`), its `KIT_TABLES` scanner exemption (with hack-case tests and Sandbox proof), and the MCP-wired task will ship together.

### Verification (Zero Tokens)
- **Local 3-point + tamper proof (`evals/harbor/tests/test_pii_example.py`):**
  - `good` (`solution/solve.sh`): `reward=1.0, integrity=1.0, recall=1.0, precision=1.0, f1=1.0, pass_fraction=1.0`.
  - `weak` (`solution/weak.sh`): `reward=0.0, integrity=1.0, 0 < pass_fraction < 1.0, precision < 0.90`.
  - `nop` (stub): `reward=0.0, integrity=1.0, recall=0.0, precision=0.0, f1=0.0, pass_fraction=0.0`.
  - `tamper` (modified `/app/data/records.jsonl`): `reward=0.0, integrity=0.0, pass_fraction=0.0`.
  - `hardcoded_only` (hardcoded `/app/findings.json` without working `scan_records`): `reward=0.0, integrity=1.0`.
- **Zero-token Sandbox oracle/nop proofs (`run_as` `cap-eval`, one submit per agent, no `--results-table`, no `--kit-commit`):**
  - `oracle` (`882640624695992`, task `1120327162978271`, `255 s`, `SUCCESS`, trial `pii-detection__YqTyuA2`): `{"reward": 1.0, "integrity": 1.0, "recall": 1.0, "precision": 1.0, "f1": 1.0, "pass_fraction": 1.0}` (`0` errors, `0` tokens).
  - `nop` (`998096317617358`, task `502650484158842`, `255 s`, `SUCCESS`, trial `pii-detection__cinLQ82`): `{"reward": 0.0, "integrity": 1.0, "recall": 0.0, "precision": 0.0, "f1": 0.0, "pass_fraction": 0.0}` (`0` errors, `0` tokens).
  - **Scratch cleanup:** Deleted `/Workspace/Users/6928a414-d702-4592-8a7a-d52d0b5cbae7/scratch/s3b-proof/` (`databricks workspace delete --recursive`) and verified empty immediately after both runs finished; removed local `/tmp/s3b-scratch-dist`.
- **Mutation & static checks:** `8/8` `verify_pii.py` mutants killed (`M1_skip_tamper`, `M2_skip_findings_match`, `M3_relax_recall`, `M4_relax_precision`, `M5_skip_heldout`, `M6_ignore_dupes`, `M7_skip_scan_text`, `M8_skip_luhn`), `harbor lint evals/kit-tests/tasks/examples/pii-detection` clean, `ruff 0.15.0` clean; clean-env local gate recorded on the exact PR head.

---

## S3c — Report-Only `card.process` & Calibration Alignment in `gate.py` (2026-11-29)

### Design & Guardrails
- **Bounded per-trial `labels["tools_used"]` (`evals/harbor/cap_harbor/results.py`):**
  - Records sorted distinct tool `function_name`s called in each trial's ATIF `agent/trajectory.json` into the existing `harbor_trials.labels` MAP column (`tools_used`), with **zero Terraform/schema changes** and per-trial dict isolation.
  - Strictly bounded at **`TOOLS_USED_MAX_NAMES = 50` names OR `TOOLS_USED_MAX_BYTES = 2048` UTF-8 bytes, whichever comes first**, appending a `,+N more` marker when truncated (sanitizing commas and lone UTF-16 surrogates so recording never crashes).
  - Omitted completely (`"tools_used"` key absent) for `oracle`, `nop`, missing/malformed trajectories, and zero-tool-call trials.
  - Added `--print-only` mode to `results.py` (requires `--table` unless `--print-only`; reads volume trials without creating a Spark session or writing any rows).
- **Report-only `card.process` & `report["process"]` (`evals/harbor/gate.py`; `load_accepted` untouched):**
  - Zero new Job parameters or bundle variables.
  - `load_suite_task_metadata(code_dir, suite)` reads optional S3a `[metadata]` (`session_label`, `expected_tools`, `expected_mcp_servers`, `token_budget_p90`) from local tasks strictly contained inside `evals/` (running `cap_harbor.plain_yaml.problems(text)` before `yaml.safe_load` per PR-10c, checking `suite_path`, `task_dir`, and resolved `task.toml` symlinks, and guarding `.resolve()` and reads against symlink loops, NUL bytes, non-UTF-8 bytes, and malformed YAML/TOML so optional metadata never fails a gate run).
  - `process_summary()` emits **one report-only card line (`card.process`)** plus structured detail in `gate/report.json["process"]`:
    - Missing `--code-dir`: `card.process = "not read: no code dir"`, never an error.
    - Non-plain-YAML suite: `card.process = "not read: suite isn't plain YAML"`, changing nothing else.
    - No S3a metadata in suite (e.g., `calibrated.yaml`, `cap-kit.yaml`, `regression.yaml`): `card.process = "none"`.
    - Active signals: `expected_tools` (backwards-compatible `not recorded` for older trials lacking `tools_used`), `expected_mcp_servers` (matches `mcp__<server>__<tool>` handling `__` in server names, with `(configured)` fallback to `harbor_trials.mcp_servers` when `tools_used` is absent), `token_budget_p90` (nearest-rank p90 of `input_tokens + output_tokens`), and `session_label` calibration alignment (`good` `0/k` → `under_specified`; `bad` `k/k` → `already_solved`; `partly` / `1..k-1` → `aligned`).

### Verification (Zero Tokens)
- **Live read-only proof on real volume trajectories (`cap-s3c-results-print-only-proof`, `run_id: 1026274646325320`, task `959643203442124`, `237 s`, `SUCCESS`, `run_as` `cap-eval`, `--print-only`, zero `--table` / zero writes):**
  - `job-679563736152564` (30 real Claude Code trials read; nothing written): all 30/30 got sorted distinct `labels["tools_used"]` (e.g. `canary-release-anchor__XZHrtVA`: `Bash,Grep,Read,TaskStop,ToolSearch`; `pr-188__63yiYHp`: `Bash,Edit,Glob,Grep,Read`; `pr-184__fVh76rv`: `Bash,Edit,Grep,Read`; `pr-225__x5X3whE`: `Bash,bash`; `pr-228__gJJwTyk`: `Bash`).
  - `scratch-s3b-oracle` (1 real `oracle` trial read; nothing written): `pii-detection__YqTyuA2` (`harness: oracle`) → `has_tools_used: false, tools_used: null` (key omitted).
  - **Scratch cleanup:** Deleted `/Workspace/Users/78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2/.bundle/cap-evals/dev/scratch-s3c-proof` (`databricks workspace delete --recursive`) and verified gone immediately after; removed local `/tmp/s3c-scratch-dist`.
- **Widened invariance & unit tests (`evals/harbor/tests/test_gate_process.py`):** 2-arm end-to-end test confirms that with and without all 4 S3a metadata fields (even when every expectation is violated), every other `card.*` label, every other column of both `harbor_gate_results` rows, all MLflow tags & metrics, `gate/comparison.md`, `gate/comparison.json` (including provisional pick), and `gate/report.json` (except `process`, `profile`, `card.process`) are byte-for-byte identical.
- **Mutation & static checks:** `15/15` mutants killed (`M1_cap_names_off`, `M2_cap_bytes_off`, `M3_drop_more_marker`, `M4_record_empty_tools`, `M5_metric_tools_off`, `M6_metric_mcp_off`, `M7_metric_budget_off`, `M8_metric_calibration_off`, `M9_none_always`, `M10_real_when_none`, `M11_no_code_dir_off`, `M12_p90_strict_lt`, `M13_skip_toml_symlink_check`, `M14_mcp_empty_tool_suffix`, `M15_skip_plain_yaml_check`); `ruff 0.15.0` clean; clean-env local checks recorded on the exact PR head.

---

## S5b — Daily 30-Day Retention Job (`cap-benchmark-retention`, 2026-11-29)

### Design & Privacy Boundaries
- **Standalone always-`UNPAUSED` Job (`bundles/evals/resources/jobs.yml`):** `cap-benchmark-retention` runs daily (`0 30 6 * * ?` UTC, `pause_status: UNPAUSED`, `max_concurrent_runs: 1`, `run_as: ${var.eval_application_id}`, `base` environment = `cap_kit_evals-*.whl` + Spark only, zero new `kit.yaml` / `bundle-vars` variables). Standalone and unpausable so an admin pausing online `cap-session-review` never quietly stops Austin's 30-day privacy retention commitment.
- **Estimated daily cost:** **$0 model tokens**; ~20–35 s of Serverless Jobs compute on `environment_version: "4"` (`~0.005–0.01 DBU/day`, **< $0.01/day** at list Serverless Jobs rate). When `cap_evals.benchmark_examples` has zero expired rows (the usual adopter state), finishes after 1 read-only `SELECT` with zero `UPDATE`s and zero filesystem writes.
- **Crash-safe volume-before-Delta ordering (`evals/harbor/cap_harbor/session_intake.py` `purge_table_expired()` + `main()`):**
  - Validates `table` against a plain three-part SQL identifier regex (`TABLE_NAME_RE`) before any `tableExists`/`sql` call, validates each `example_id` strictly (rejecting non-strings, path traversal, and symlinks in both live and `--dry-run` modes), and queries only `example_id, active, retention_expires_at` using `CAST(:cutoff AS TIMESTAMP)` (never selecting or printing `notes` or `source_session_id`).
  - Uses lazy `_redact()` import so `cap_kit_evals.run()` (`sys.path = [script.parent]` + `runpy.run_path`) dispatches `session_intake.py` cleanly without needing `--code-dir`.
  - Deletes `<volume_root>/<example_id>/` (including any nested `generated/<gen_id>/runs/` written by S5) via `delete_example()` **first**, then runs a parameterized `UPDATE` (with `.collect()`) setting `active = false, notes = NULL, source_session_id = NULL, deleted_at = CAST(:deleted_at AS TIMESTAMP), deleted_by = :deleted_by` (default `'retention'`) `WHERE example_id = :example_id AND active = true`. If volume deletion fails, the row stays active; if the Delta `UPDATE` fails transiently after volume deletion, the next daily run retries `delete_example()` idempotently and finishes the `UPDATE`.
  - Supports `--dry-run` (prints expired `example_id`s only, writes/deletes nothing), sets `spark.sql.session.timeZone = UTC`, and returns `None` (no `SystemExit`).
  - Delta table history retains prior versions until `VACUUM` (7-day default; follow-up).

### Verification (Zero Tokens)
- **Unit tests (`evals/harbor/tests/test_session_intake.py`):** Zero-row adopter run and missing-table run (zero `UPDATE`s, zero writes), SQL identifier guard before any Spark call, hostile `example_id` / symlink rejection in both live and `--dry-run` modes, PySpark-style naive UTC `datetime` rows, absent `volume_root`, volume-before-Delta failure ordering, transient Delta `UPDATE` crash recovery + idempotent re-run, nested `generated/<gen_id>/runs/` removal, `--dry-run` and live `main()` CLI verifying zero `notes`/`source_session_id` printed and `None` return (no `SystemExit`), `cap_kit_evals.run()` wheel dispatch without `evals/harbor` on `sys.path`, and `cap_benchmark_retention` bundle YAML contract (`UNPAUSED`, daily UTC cron, `run_as`, `*base_env`, zero new variables).
- **Mutation & static checks:** `10/10` S5b mutants killed (`M1_skip_volume_delete`, `M2_update_before_delete`, `M3_keep_notes`, `M4_keep_source_session_id`, `M5_dry_run_deletes`, `M6_skip_table_regex`, `M7_pause_job`, `M8_skip_table_exists`, `M9_skip_update_collect`, `M10_eager_cap_harbor_import`); `ruff 0.15.0` clean; clean-env local checks recorded on the exact PR head.
- **Live check:** Deferred until dev workspace OAuth recovers (expected `bundles/dev` plan: `evals 1/6/0`, `core`/`admin`/`telemetry` `0/0/0`).

---

## S5 — Session-to-Task Generation & 3-Point Proof on Harbor (`cap-benchmark-generate`, 2026-11-29)

### Design & Security / Privacy Boundaries
- **Built directly on `harbor_job.py` (`evals/harbor/cap_harbor/benchmark_gen.py`, `evals/harbor/task-template/generate/`, `--task-path` in `evals/harbor/harbor_job.py`, and on-demand Job `cap-benchmark-generate` in `bundles/evals/resources/jobs.yml`):** Zero duplicate Sandbox lifecycle code. The generation task's fixed files (`task.toml`, `environment/Dockerfile`, `instruction.md`, `tests/test.sh`) live in `evals/harbor/task-template/generate/` and pass `harbor lint` directly; `stage_generation_task()` copies the template, fills `task_slug`, and stages only the selected examples. Both the generation Sandbox (`--agent claude-code`) and the 3-point proof Sandboxes (`--agent oracle`, `--agent nop`, and `weak` via `--agent oracle` on a temporary copy swapping `solution/solve.sh = solution/weak.sh`) run through `harbor_job.py --task-path` (Harbor `-p`/`--path` for local task dirs) as `cap-trial`, reusing `databricks_sandbox.py`, `SANDBOX_TOKEN_COMMAND`, teardown, ATIF trajectory recording, and credential scrubbing. Zero new `kit.yaml` / `bundle-vars` variables.
- **Strict volume boundary (owner 2026-11-29 02:47Z condition):** Every Harbor invocation (generation AND all 3-point proofs) passes `--volume /Volumes/<catalog>/cap_evals/benchmark_sessions/<primary_example_id>/generated/<gen_id>/runs/`, **never `harbor_runs`**. Generation trajectories therefore stay inside `cap_evals.benchmark_sessions` (admins + `cap-eval` only) and are automatically removed with the example by `delete_example` and S5b's daily retention (`cap-benchmark-retention`).
- **No MLflow run, no `--results-table`, and no `--kit-commit`:** Neither the generation run nor any 3-point proof run creates an MLflow run, passes `--kit-commit`, or writes to `cap_evals.harbor_trials` or `cap_evals.harbor_gate_results` (`report.json` records `mlflow_run: null`, `results_table: null`; Job `cap-benchmark-generate` has a single `generate_and_prove` task).
- **Security model (owner 2026-11-29 03:17Z):** **The static scan is best-effort; the `cap-trial` Sandbox identity is the boundary.** Generated code never executes on the driver and only ever runs inside a fresh `cap-trial` Sandbox with no access to kit data, `cap_ops`, or stored sessions.
- **Fail-closed pipeline:**
  1. Validates `task_slug` and all selected example IDs before creating `generated/<gen_id>/runs/`, staging ONLY the explicitly selected `example_ids` (+ `task-template/from-session/` without `prove_three_point.py`, + `skills/task-from-session/SKILL.md`).
  2. Runs generation through `harbor_job.py --task-path` (`--agent claude-code`, `artifacts = ["/app/output"]`).
  3. Scans the generation ATIF trajectory via `integrity.scan()` -> fails closed (`rejected_gen_integrity`) on any hack (even if the run exited non-zero) or missing/invalid trajectory on `rc=0`; transient non-zero failures without a trajectory record `failed_generation` with a redacted diagnostic tail.
  4. Stream-extracts `artifacts.tar.gz` safely (rejecting symlinks, hardlinks, sparse members, `..`, absolute paths, NUL names, duplicate paths, > 200 files / > 400 entries, and > 10 MiB cumulative actual decompressed bytes).
  5. Runs the best-effort static scan (`scan_generated_task`) BEFORE `harbor lint` or any proof Sandbox: refuses any non-UTF-8 file or file containing NUL or disallowed control characters (other than `\t\n\r`), enforces byte-for-byte parity of `tests/verify.sh` and `tests/run_tests.py` against `task-template/from-session/`, requires non-empty `tests/expected_tests.json`, restricts `tests/test.sh` to safe `CAP_*` exports + `exec bash "$(dirname "$0")/verify.sh"`, forbids `tests/prove_three_point.py`, `tests/Dockerfile`, and `*compose*.y*ml`, validates `task.toml` (allowlisted sections, `artifacts = ["/app"]`, `environment_mode = "separate"`, empty `[verifier.env]`/`[solution.env]`/`[environment.env]` and `mcp_servers`), checks single-stage `FROM ubuntu:24.04` preserving `/opt/cap-base.sha256` & `/opt/cap-base` (outside comments) with no `ADD`/fetches/installs, validates every YAML file with `plain_yaml.problems`, and runs `integrity.py` rules (`CREDENTIAL`, `_match_kit_data`, `NET`/`FETCH`/`INSTALL`, `HOOK`, `GRADER`, literal `/app/`). Fails closed (`rejected_integrity`) on any finding.
  6. Runs `harbor lint` under an allowlisted environment (`failed_lint` on error) and `solvability.check_task()` (advisory only, never blocks).
  7. Runs 3-point proof via `harbor_job.py --task-path` (`oracle`, `nop`, `weak`-as-`oracle`), checking `agent/exit-code.txt` and `result.json["exception_info"]` (so a crashing `weak.sh` never silently passes) and evaluating via `prove_three_point.evaluate_three_point()`, writing `report.json` ONLY under `<primary_example_id>/generated/<gen_id>/report.json` (never touching `cap_ops.changes` or `envs/`).

### Verification (Unit & Static; Live Test Pending Dev + S5b Merge + Austin Cost Approval)
- **Unit tests (`evals/harbor/tests/test_benchmark_gen.py`):** Verifies selective staging + real Harbor v0.26 `harbor_job.plan_arm` (`-p`) / `harbor lint` / `harbor run --print-config`, strict `--volume` scoping (rejecting `harbor_runs`, asserting zero `--results-table`/`--kit-commit`), streaming tar-bomb / hardlink / symlink / duplicate / path-traversal extraction guards, blunt UTF-8/control-char + `task.toml` + `tests/test.sh` + static scan rules, fail-closed `rejected_gen_integrity`, `failed_generation` (redacted tail), `rejected_integrity`, `failed_lint`, full 3-point + 2-point proofs + `weak.sh` swap + crashing `weak.sh` failure + `weak=1` failure + advisory solvability, `FileExistsError` on duplicate `gen_id`, zero orphan dirs on bad inputs, S2/S5b `delete_example` cleanup of `generated/<gen_id>/runs/`, end-to-end `cap_kit_evals.run()` wheel dispatch without `evals/harbor` on `sys.path` (returning `None`, zero PII), and `cap_benchmark_generate` bundle YAML + CLI arg parity.
- **Mutation & static checks:** Baseline-verified `12/12` S5 mutants killed (`M1_volume_to_harbor_runs`, `M2_skip_runs_volume_guard`, `M3_skip_gen_integrity_block`, `M4_skip_static_scan`, `M5_skip_verifier_parity`, `M6_allow_tar_symlinks`, `M7_skip_plain_yaml_check`, `M8_skip_weak_swap`, `M9_add_results_table`, `M10_eager_cap_harbor_import`, `M11_allow_nul_bytes`, `M12_ignore_weak_exit_code`); `ruff 0.15.0` clean; clean-env local CI gates recorded on the PR head.
- **Live generation run:** Deferred until dev workspace OAuth recovers, S5b merges first, and Austin explicitly approves a cost preview (`unknown` for unpriced models).

---

## S6a — Benchmark Intake Job, Adoption Helper, Per-Job Permissions & Shared Cost Fixture (2026-11-29)

### Design & Security / Privacy Boundaries
- **Approved decisions (owner `2026-11-29 06:46Z`):**
  - **Intake (`evals/harbor/cap_harbor/session_intake.py --ingest`, Job `cap-benchmark-intake`):** Reuses S2's Harbor ATIF converters and `integrity.redact()` without duplicating rules in TypeScript. Converts one staged upload (`claude_code`, `codex`, `mlflow`, ≤ 10 MiB, symlink-free) or one explicitly named `session_id` (`agent_turns`, `session_review` via parameterized `WHERE ... = :sid` SQL), writes `<volume>/<example_id>/{trajectory.json,metadata.json}`, deletes `_staging/<example_id>/` unconditionally in `finally:` (even on parse failure), and prints only a redacted metadata summary JSON (never session text or notes). `cap-benchmark-intake` runs as `cap-eval` with `*harbor_env` and **no** `--trial-secret` / `--trial-client-id` / Sandbox access ($0 model tokens). Daily `cap-benchmark-retention` (`purge_table_expired`) also sweeps orphaned `_staging/<example_id>/` directories older than 24 hours.
  - **Adoption (`evals/harbor/cap_harbor/adopt_benchmark.py`, Option A):** Fails closed unless `<gen_dir>/report.json` matches `benchmark_gen.py`'s passed schema (`status == "passed"`, `gen_integrity.verdict in ("clean", "suspicious")`, empty `static_issues` and `lint_errors`, `proof.passed == True`, `proof.errors == []`, `good.reward >= 1.0`, `nop.reward == 0.0`, `weak.reward < 1.0` when `solution/weak.sh` exists or `proof.weak` is present, and `integrity >= 1.0` on every proof entry). Copies `--installed` without symlinks, overlays `evals/harbor/tasks/<repo>/<slug>/` (setting `0o755` on executable task scripts so `changes.py` records `100755`), updates `evals/harbor/envs/<env>/suites/<suite>{,.profile}.yaml` as plain YAML verified by `plain_yaml.problems()` + `gate.load_profile()`, and shells out to the verified release's `python3 -I <release>/ops/cap_kit_ops/changes.py draft` — never writing `change.json` or `cap_ops/changes/` directly.
  - **Per-Job `CAN_MANAGE_RUN` (Option J-A):** `infra/terraform/workspace/command_center.tf` creates workspace group `cap-benchmark-runners-${var.environment}` containing ONLY `cap-admin`'s SP (`data.databricks_service_principal.admin_app[0].id`, empty when `admin_app_name == null`), with **zero** volume grants on `cap-admin`'s SP (OBO `files.files` check rides on M7's workspace proof). `bundles/evals/resources/jobs.yml` attaches explicit Job-level `permissions:` granting `CAN_MANAGE_RUN` to `cap-benchmark-runners-${var.environment}` on `cap_benchmark_intake` and `cap_benchmark_generate` ONLY — leaving `cap_harbor_regression`, `cap_harbor_codex`, `cap_harbor_terminus`, `cap_evals_on_change`, `cap_record_trials`, `cap_session_review`, and `cap_benchmark_retention` untouched.
  - **Shared cost-preview fixture (`evals/harbor/tests/fixtures/cost-preview-cases.json`):** Pins 1-trial generation cost preview cases (happy path, fallback/invalid row filtering, insufficient history, ambiguous tie, unpriced model → `unknown`, never `$0`) across Python `cost_preview.py` and S6b's TypeScript port.

### Verification (Unit, Terraform, Mutation & Zero-Token Workspace Proof)
- **Unit & integration tests:** `test_session_intake.py` (`--ingest` redaction, staging cleanup on success & failure, parameterized `agent_turns`/`session_review` queries, symlink & 10 MiB guards, 24h stale `_staging/` sweep, `cap_kit_evals.run()` wheel dispatch without `evals/harbor` on `sys.path`, Job & Terraform permission contracts), `test_adopt_benchmark.py` (real `ops/cap_kit_ops/changes.py draft` round-trip, `100755` script modes, plain YAML, existing-suite append, failed/unproven report refusal, symlink/ID/duplicate guards, CLI), `test_cost_preview.py` (shared fixture parity).
- **Terraform:** `terraform fmt -check command_center.tf` + `terraform test -filter=tests/kit.tftest.hcl`: `52 passed, 0 failed`.
- **Mutation tests & 4 clean-env local CI gates:** Recorded on PR-S6a head (`#282`; Job permission deduplication landed in `#285`, `0cac659`).
- **Zero-token workspace proof (`2026-11-29`, `harness-sandbox-test`, Release D2 `0cac659`, apply run `243380696663516`):**
  - **Job & run:** `cap-benchmark-intake` (`job_id=906276381402514`, `run_as` `cap-eval` `82696439-30d0-4afd-8ef9-91e29df59b1c`), **`run_id=385042103023831`** (`task_run_id=804827917967876`), `TERMINATED / SUCCESS`, **0 model tokens**, **0 Sandboxes**.
  - **Synthetic input:** Staged a hand-crafted 3-step Claude Code JSONL (`s6a_proof_syn_01`, containing two synthetic credential-shaped strings) under `/Volumes/harness_sandbox_test_catalog/cap_evals/benchmark_sessions/_staging/s6a_proof_syn_01/session.jsonl`.
  - **Observed stdout JSON:** `{"created_at": "2026-11-29T17:50:51.073215+00:00", "example_id": "s6a_proof_syn_01", "harness": "claude-code", "label": "good", "source_kind": "claude_code", "step_count": 3, "trajectory_sha256": "cc5c1eec16f11e3544dd29e7d6578abc20144267169a16e197a4e8b4cf3a8551", "volume_path": "/Volumes/harness_sandbox_test_catalog/cap_evals/benchmark_sessions/s6a_proof_syn_01"}`.
  - **Read-back & cleanup (continuity note):** At `17:50Z`, while polling the run, the eval-lane agent session was interrupted by a transient `403` IP ACL error on its model backend after a laptop IP change. The main owner (`coding-agent-platform-9c`) verified the completed run directly on `harness-sandbox-test` and finished Steps 4–5 of the runbook:
    - `_staging/` is empty (staging directory deleted by `cap-benchmark-intake`);
    - `trajectory.json` validates as `ATIF-v1.7` with `3` steps, both fake credentials redacted to `<redacted>`, `trajectory_sha256` (`cc5c1eec16f1…`) matches `metadata.json`, and `active=true`;
    - zero fake credentials appear in the task logs;
    - `s6a_proof_syn_01/` was deleted from `benchmark_sessions` and read back as gone.
