# Releases V, W, X, and Y Gate Record on harness-sandbox-test (2026-12-05)

<!-- source: docs/plan.md -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/evidence-draft.md -->
<!-- source: ~/.cap-dev/tmp/supervisor/packets/evidence/m17-facts.md -->

Summary of local release gates and workspace rollouts for Releases V, W, and X, plus the local gate record for Release Y (`wip/rely-train`), captured from laptop-local logs and run artifacts after the `harness-sandbox-test` workspace's external S3 catalog bucket was found unavailable about 01:30–01:33Z on 2026-12-06 (between X's stage at 15:24Z on 2026-12-05 and that check).

All local gates ran on exact train heads because hosted GitHub Actions were unavailable during this window. No model tokens were spent in any of these release rollouts. Profile `harness-sandbox-test` only. Admin emails are masked as `<admin>`. Release zips are not committed; each release is identified by its commit SHA, tree SHA, `manifest.sha256` anchor, `staged` line, and eval wheel hash.

---

## Release V: Eval Honesty (Phase 0) and Home Page (Kit Step 4) — LIVE

<!-- source: ~/.cap-dev/tmp/m17/release-v/gate-final/summary.log -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/from-pin.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/staged -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/cap-kit-163f265c308d.manifest.sha256 -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/wheel-expected -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/record.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/app.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-v/run/output.json -->
<!-- source: ~/.cap-dev/tmp/supervisor/packets/evidence/m17-facts.md -->
<!-- source: docs/plan.md -->

**Claim:** Release V (PR #337, main CUT `163f265c308d2c661155497b2c3691b3d734426f`, tree `ed66fb0894343db5e5bc351dd8a63b482e356e25`, identical to the gated train `6eaa4da196bc11a07b2c8ba0c330ec33320a0f01`) shipped eval honesty (Phase 0 WP0.1–0.5, WP0.8 rounding, prove-only mode with confined `task_dir`, refusal of unproven uploads from value/guard suites, retention acting at draft time) and kit step 4 (Home page). It upgraded the `prod` install on `harness-sandbox-test` from Release U (`b52134144dc6dc0b2e92a0e8178016d33e2e5584`, anchor `5208328ca382e2f55fe5f3ca47d072d0b8cddf19742acb6c81d866e5286bd199`) via release → upgrade → approve → apply. The post-apply re-plan was empty in every stage.

**Gate (`release-v/gate-final/summary.log`, 23:43Z–00:13Z, train `6eaa4da196bc` / tree `ed66fb089434`, base `b52134144dc6`):**
- Scope: 50 files changed (`1 .agents/skills`, `33 bundles/admin/app`, `1 bundles/evals`, `2 docs`, `6 evals/harbor`, `7 evals/harbor/tests`); 0 outside scope; 0 bundle YAML (`app.yml`, `databricks.yml`, `resources/`) changes.
- Lint & Terraform: `ruff` passed; Terraform `fmt -check` rc=0, `init -backend=false` rc=0, `validate` rc=0, `bundle-vars` test **31 passed, 0 failed**.
- Upgrade TF-0 & `#147` checks (applied inputs `086fdfd942bd`): 6 of 6 rendered client files identical; `restful_resource.coding_agent_config` body/locals unchanged; 0 TF blocks added or removed; `#147` drop-in check PASS; `trial-env-probe.py` PASS (strips all 8 telemetry env keys and `otelHeadersHelper`).
- Adopter-docs hygiene: 0 hits. `config-check`: rc=0, 0 failures.
- Python tests: `evals/harbor/tests` **1581 passed, 65 skipped** (`281.22s`; `test_integrity.py` alone: **409 passed**); `ops/tests` (docs-reading file, py312): **32 passed**; `test_bootstrap.py` (py310, 7 chunks): **566 passed**.
- Dependencies: `package.json` and `pnpm-lock.yaml` unchanged.
- Admin app: `pnpm install --frozen-lockfile` rc=0, typecheck rc=0, lint rc=0 (`0 errors, 8 warnings`), `lint:ast-grep` rc=0, format rc=0, **1172 tests passed**, build `1.06s`; built fonts check PASS (`DM Sans Variable` 2 self-hosted files, `DM Mono` 4 self-hosted files, 0 remote URLs).
- `bundle validate --strict -t kit`: `admin` 0 warnings / 0 errors; `evals` 1 warning (scratch folder ACL only) / 0 errors; scratch folder `/Workspace/Users/<admin>/cap-scratch-bundle-validate` deleted.
- New query `service_usage_daily_7d` passed read-only `EXPLAIN` on prod (`docs/plan.md`).
- Contracts: 3-way `card.*` keys **38 = 38** (app reads 29, 0 bare); E13 parity 59/59 table, 16/16 golden, 17/17 edge, 0 hard-coded reasons.

**Rollout (2026-12-05, `harness-sandbox-test`, env `prod`):**
- **From (pin):** Release U (`up-326def992a40-5208328ca382`), inputs digest `086fdfd942bd127ffa86b9abda76a6a9df811a3a4f2d793fe8ada1425bf4fd71`, wheel `cap_kit_evals-0.1.0+33bb116cac29-py3-none-any.whl`, tracing enabled for `CODING_AGENT_CLAUDE_CODE` and `CODING_AGENT_CODEX`.
- **Merge:** PR #337 merged 01:14Z; CUT `163f265c308d2c661155497b2c3691b3d734426f`, tree `ed66fb08…` (matches gated tree).
- **Stage (01:20Z):**
  - `staged`: `163f265c308d2c661155497b2c3691b3d734426f 505ef4378d51aea08bb64d8c15106f116aa44e73ce8f6e0f69b54dce9e5b3800`
  - `cap-kit-163f265c308d.manifest.sha256`: `505ef4378d51aea08bb64d8c15106f116aa44e73ce8f6e0f69b54dce9e5b3800  MANIFEST` (1367 files in release zip)
  - `wheel-expected`: `cap_kit_evals-0.1.0+45a3bacd3418-py3-none-any.whl` (wheel method check reproduced FROM Release U `b52134144dc6` / `+33bb116cac29` → TO V `163f265c308d` / `+45a3bacd3418`)
  - Change ID: `up-5208328ca382-505ef4378d51`; `--verify-release` and `state before` PASS.
- **Plan (mode `upgrade`, 01:26Z):** run `128019727974430`, envelope `ece05ff6d9b4`: evals 10 Job updates, core/admin/terraform/telemetry 0 resource changes.
- **Approve & Apply (01:33Z):** run `923165747513060` SUCCESS at 01:33:37Z; install record `applied_at` `2026-12-05T01:31:23Z`, `admin_code_at` `2026-12-05T01:33:17Z`, release `505ef4378d51…`, commit `163f265c308d…`, inputs digest `086fdfd942bd…` unchanged. `cap-admin` active deployment `01f1f04b956e1dd5a1233e74fe405b1a` (`2026-12-05T01:31:24Z`, status `SUCCEEDED`, app `RUNNING`, compute `ACTIVE`).
- **Replan (`release-v/run/output.json`):** job `673502739227031`, parent run `145277075973051` (task run `1070211250359212`), `SUCCESS` (`t=60.7s`, commit `163f265c308d…`, target `kit`, Databricks CLI `1.26.0`, Terraform `1.17.1`):

  | Stage | Plan |
  |---|---|
  | core | skip 24, 0 changes, 0 destructive |
  | admin | skip 2, 0 changes, 0 destructive |
  | terraform | `"No changes. Your infrastructure matches the configuration."` (131 unchanged, 0 changes, 0 destructive) |
  | telemetry | skip 10, 0 changes, 0 destructive |
  | evals | skip 32, 0 changes, 0 destructive |

  `catalog_access` already in place (`<admin>`, `cap-approvers-<workspace_id>-prod`).
- **`post` checks (01:37Z–01:38Z):** eval wheel `cap_kit_evals-0.1.0+45a3bacd3418-py3-none-any.whl` on all 10 evals Jobs; `kit_commit` `163f265c` on the 3 Harbor Jobs; new Job parameters live on `session-review`, `benchmark-generate`, and `draft-change`; tracing unchanged (enabled for both harnesses); `post/install.sh` unchanged.

**Browser checks:** Pending at V completion; superseded by Release W's rollout later on 2026-12-05.

**What wasn't tested in V:**
- Browser walkthrough of the new Home page was not completed separately on V before W replaced it.
- No live eval runs, prove-only Job runs, or model-token spends ran on V.
- Codex client tracing positive control remained untested (only Claude Code tracing had a live positive control under TR1).

---

## Release W: Changes Redesign (Kit Step 5) and Review Provenance (WP3.8-lite) — LIVE & Browser-Checked

<!-- source: ~/.cap-dev/tmp/m17/release-w/evidence-draft.md -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/gate-final/summary.log -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/from-pin.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/staged -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/cap-kit-153258287765.manifest.sha256 -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/wheel-expected -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/record.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-w/run/output.json -->
<!-- source: ~/.cap-dev/tmp/supervisor/packets/evidence/m17-facts.md -->
<!-- source: docs/plan.md -->

**Claim:** Release W (PR #338, main CUT `1532582877657dfa6d68e6c579610d2bca16446a`, tree `de705b5bbd7cfdb27bad057373831ed01bdba538`, identical to the gated train `34c43555524492f51fd10b1a3d356af948ae4032`) shipped the Changes redesign (kit step 5) and judge-free review provenance (WP3.8-lite: `card.review_provenance`, `expired_integrity_review`, design-E8 v3.4). It upgraded the `prod` install on `harness-sandbox-test` from Release V via release → upgrade → approve → apply. The post-apply re-plan was empty in every stage, `post` checks passed, and human browser checks passed.

**Gate (`release-w/gate-final/summary.log`, 02:16Z–02:24Z, train `34c435555244` / tree `de705b5bbd7c`, base `163f265c308d`):**
- Scope: 31 files changed (`20 bundles/admin/app`, `1 docs`, `5 evals/harbor`, `5 evals/harbor/tests`); 0 outside scope; 0 bundle YAML changes.
- Lint & Terraform: `ruff` passed; Terraform `fmt -check` rc=0, `init -backend=false` rc=0, `validate` rc=0, `bundle-vars` test **31 passed, 0 failed**.
- Upgrade TF-0 & `#147` checks (applied inputs `086fdfd942bd`): 6 of 6 client files identical; `coding_agent_config` body/locals unchanged; 0 TF blocks added or removed; `#147` drop-in check PASS; `trial-env-probe.py` PASS.
- Adopter-docs hygiene: 0 hits. `config-check`: rc=0, 0 failures.
- Python tests: `evals/harbor/tests` **1592 passed, 65 skipped** (`263.06s`; `test_integrity.py` alone: **409 passed**); `ops/tests` (docs-reading file, py312): **32 passed**; `test_bootstrap.py` (py310) skipped (no `ops/`, `quickstart.md`, or `prerequisites.md` changes).
- Dependencies: `package.json` and `pnpm-lock.yaml` unchanged.
- Admin app: `pnpm install --frozen-lockfile` rc=0, typecheck rc=0, lint rc=0 (`0 errors, 8 warnings`), `lint:ast-grep` rc=0, format rc=0, **1180 tests passed**, build `1.18s`; built fonts check PASS (`DM Sans Variable` 2 files, `DM Mono` 4 files, 0 remote URLs).
- `bundle validate --strict -t kit`: `admin` 0 warnings / 0 errors; `evals` 1 warning (scratch folder ACL only) / 0 errors; scratch folder deleted.
- Contracts: 3-way `card.*` keys **39 = 39** (design-E8 v3.4; app reads 29, 0 bare); E13 parity 59/59 table, 16/16 golden, 17/17 edge, 0 hard-coded reasons.

**Rollout (2026-12-05, `harness-sandbox-test`, env `prod`):**
- **From (pin):** Release V (`up-5208328ca382-505ef4378d51`), inputs digest `086fdfd942bd…`, wheel `cap_kit_evals-0.1.0+45a3bacd3418-py3-none-any.whl`, tracing on for both harnesses.
- **Merge:** PR #338 merged `2026-12-05T05:29:35Z`; CUT `1532582877657dfa6d68e6c579610d2bca16446a`, tree `de705b5b…` (matches gated tree).
- **Stage:**
  - `staged`: `1532582877657dfa6d68e6c579610d2bca16446a cae1a5ccdd1ffe8a5203828659ebe3747af1f711a81d2629f401da07d3526e24`
  - `cap-kit-153258287765.manifest.sha256`: `cae1a5ccdd1ffe8a5203828659ebe3747af1f711a81d2629f401da07d3526e24  MANIFEST` (1367 files in release zip; zip and both exported notebooks byte-identical)
  - `wheel-expected`: `cap_kit_evals-0.1.0+ed6acb61bd33-py3-none-any.whl` (wheel method check reproduced FROM Release V `163f265c308d` / `+45a3bacd3418` → TO W `153258287765` / `+ed6acb61bd33`)
  - Change ID: `up-505ef4378d51-cae1a5ccdd1f`; `--verify-release` and `state before` OK.
- **Plan (mode `upgrade`, 06:58Z):** run `1077580312990612`, envelope `61f9c336e4f8`: core/admin/terraform (131 unchanged)/telemetry 0 changes; evals 10 Job updates; 0 destructive.
- **Approve & Apply:** run `272794683375957` of `cap-deploy-prod` (`673502739227031`), mode `apply`, change `up-505ef4378d51-cae1a5ccdd1f`, 06:59:37Z–07:04:06Z, `SUCCESS` (every stage ok); install record `applied_at` `2026-12-05T07:02:04Z`, `admin_code_at` `2026-12-05T07:03:58Z`, release `cae1a5ccdd1f…`, commit `153258287765…`, inputs digest `086fdfd942bd…` unchanged. `cap-admin` active deployment `01f1f079c7b61fad993a63e69fe91b54` (`07:02:05Z`, `SUCCEEDED`, app `RUNNING`, compute `ACTIVE`).
- **Replan (`release-w/run/output.json`):** job `673502739227031`, parent run `464886768786725` (task run `929585070238621`), `SUCCESS` (`t=62.6s` log / `86s` wall, commit `153258287765…`, target `kit`):

  | Stage | Plan |
  |---|---|
  | core | skip 24, 0 changes, 0 destructive |
  | admin | skip 2, 0 changes, 0 destructive |
  | terraform | `"No changes. Your infrastructure matches the configuration."` (131 unchanged, 0 changes, 0 destructive) |
  | telemetry | skip 10, 0 changes, 0 destructive |
  | evals | skip 32, 0 changes, 0 destructive |

  `catalog_access` already in place (`<admin>`, `cap-approvers-<workspace_id>-prod`).
- **`post` checks (07:29Z):** `kit_commit` `153258287765` on the 3 Harbor Jobs; wheel `cap_kit_evals-0.1.0+ed6acb61bd33-py3-none-any.whl` on all 10 evals Jobs; tracing unchanged (on for both harnesses); Release V's Job parameters intact.

**Browser checks (a person, 2026-12-05 07:33Z): PASSED** (Changes page, kit §9.5):
- one primary button following the lifecycle (`Plan`, then `Approve plan`, then `Apply`);
- a refused Approve shows `"Approve refused"` and stays disabled until the eval run or plan changes;
- a network or server error shows `"Couldn't reach the server"` with `Try again`;
- status chips read in plain words.

**What wasn't tested in W:**
- No live eval run or integrity-review expiry run exercised `card.review_provenance` or `expired_integrity_review` against real review rows on `harness-sandbox-test`.
- Client display of `card.review_provenance` was not yet in W (deferred to Release X).
- No real developer sessions were run through the value-proof loop (pilot runbook proved milestone A was not yet runnable end to end on main-after-W).

---

## Release X: Catalog/Evals/Usage Redesign, WP2.1 Faithfulness, Value-Path, WP0.6 Plan Record, WP5.2 Export — MERGED & STAGED (NOT INSTALLED)

<!-- source: ~/.cap-dev/tmp/m17/release-x/gate-x1/summary.log -->
<!-- source: ~/.cap-dev/tmp/m17/release-x/run/from-pin.json -->
<!-- source: ~/.cap-dev/tmp/m17/release-x/run/staged -->
<!-- source: ~/.cap-dev/tmp/m17/release-x/run/cap-kit-03467680a797.manifest.sha256 -->
<!-- source: ~/.cap-dev/tmp/m17/release-x/run/wheel-expected -->
<!-- source: ~/.cap-dev/tmp/supervisor/packets/evidence/m17-facts.md -->
<!-- source: docs/plan.md -->

**Claim:** Release X (PR #339, main CUT `03467680a7973ea06ccbc9c5de686a3da46b0d4b`, tree `e196709bc787b12003b9e241247453e83772d6be`, identical to the gated train `adab558184543d212c29e7302709d25148b1e548`) merged 10 branch merges in two trains joined in `adab5581`: the app train `9b004e8d` (7 branches: `usage` + U1 live-poll, `changes-list`, `evals-v2` + `POST /api/cc/benchmarks/prove-uploaded`, `statement` WP5.2 export, `catalog`, `wp02-seed`, `wp38-client` = WP3.8-lite client display) and the evals train `c1b015fc` (3 branches: `plan-record` WP0.6 + `card.plan_check` + `value_sample_draws` `window_start`/`window_end` + gaps 95–100, `value-path` B1/B2/B3/B5, `faithfulness` WP2.1 sampling & `card.faithfulness`). Release X passed all local gates, merged to `main`, and was staged, but **never installed** on `harness-sandbox-test`.

**Gate (`release-x/gate-x1/summary.log`, 08:22Z–10:11Z, resumed 09:44Z at ops chunk `am` after laptop crash; train `adab55818454` / tree `e196709bc787`, base `153258287765`):**
- Scope: 102 files changed (`2 .agents/skills`, `70 bundles/admin/app`, `1 bundles/evals`, `4 docs`, `10 evals/harbor`, `13 evals/harbor/tests`, `1 infra/terraform/workspace/eval_results.tf`, `1 ops/cap_kit_ops/changes.py`); 0 outside scope; 0 bundle YAML changes.
- Lint & Terraform: `ruff` passed; Terraform `fmt -check` rc=0, `init -backend=false` rc=0, `validate` rc=0, `bundle-vars` test **31 passed, 0 failed**.
- Upgrade TF-0 & `#147` checks (applied inputs `086fdfd942bd`): 6 of 6 client files identical; `coding_agent_config` body/locals unchanged; 0 TF blocks added or removed; `#147` drop-in check PASS; `trial-env-probe.py` PASS.
- Infra diff check: **PASS** — 1 expected in-place update on `databricks_sql_table.value_sample_draws` adding `window_start` and `window_end` (`removed lines 0`; Databricks provider 1.140.0 `ADD COLUMN` in place, no `force_new`).
- Adopter-docs hygiene: 0 hits. `config-check`: rc=0, 0 failures.
- Python tests: `evals/harbor/tests` **1722 passed, 65 skipped** (`422.22s`; `test_integrity.py` alone: **409 passed**); `ops/tests` (py312, 16 chunks): **1819 passed**; `test_bootstrap.py` (py310, 7 chunks): **566 passed**.
- Dependencies: `package.json` and `pnpm-lock.yaml` unchanged.
- Admin app: `pnpm install --frozen-lockfile` rc=0, typecheck rc=0, lint rc=0 (`0 errors, 17 warnings`), `lint:ast-grep` rc=0, format rc=0, **1237 tests passed**, build `993ms`; built fonts check PASS.
- `bundle validate --strict -t kit`: `core`, `admin`, `telemetry` 0 warnings / 0 errors; `evals` 1 warning (scratch folder ACL only) / 0 errors; scratch folder deleted.
- Job-argv smoke (every `python_wheel_task` default parameters through real `argparse`): rc=0, **PASS (29 ok)**.
- Secret scan (`--no-verify`, re-run 10:12Z; original section preserved in `release-x/gate-x1/summary.first-scan.log`): 102 tip files (22 findings) vs 83 base files (19 findings), **0 new findings** (3 reviewed test-fixture false positives: `ValueStatementExport.test.tsx:92`, `value-statement.test.ts:23`, `test_jobs_argv_smoke.py:31`).
- Read-only prod `EXPLAIN` (2/2): `gate_results.obo.sql` `SUCCEEDED`; `value_work_types.obo.sql` `SUCCEEDED`.
- Contracts: 3-way `card.*` keys **41 = 41** (design-E8 v3.7; app reads 32, 0 bare); E13 parity 59/59 table, 16/16 golden, 17/17 edge, 0 hard-coded reasons.

**Rollout — PENDING APPLY (staged; notebook plan never ran; workspace storage found unavailable 2026-12-06 ~01:30–01:33Z):**
- **From (pin):** Release W (`up-505ef4378d51-cae1a5ccdd1f`), inputs digest `086fdfd942bd…`, wheel `cap_kit_evals-0.1.0+ed6acb61bd33-py3-none-any.whl`, tracing on for both harnesses.
- **Merge (`2026-12-05T14:44:22Z`):** PR #339 merged; CUT `03467680a7973ea06ccbc9c5de686a3da46b0d4b`, tree `e196709b…` (matches gated tree).
- **Stage (completed `15:24Z`; `staged` `15:24:16Z`, `uploaded/` readback `14:51:59Z`):**
  - `staged`: `03467680a7973ea06ccbc9c5de686a3da46b0d4b 95174e2e5d2a738e92d05107719560329a2e80e5d4c1b4de93804b31c5327822`
  - `cap-kit-03467680a797.manifest.sha256`: `95174e2e5d2a738e92d05107719560329a2e80e5d4c1b4de93804b31c5327822  MANIFEST` (zip and both exported notebooks byte-identical; `--verify-release` OK; `state before` OK)
  - `wheel-expected`: `cap_kit_evals-0.1.0+e5da416d64ad-py3-none-any.whl` (wheel method check reproduced FROM Release W `153258287765` / `+ed6acb61bd33` → TO X `03467680a797` / `+e5da416d64ad`)
  - Change ID: `up-cae1a5ccdd1f-95174e2e5d2a`
  - Predicted upgrade plan: TF 1 in-place (`value_sample_draws` +2 columns), evals 10 updates + 2 creates, admin code deploy.
- **Plan / Approve / Apply / Replan / `post`:** **Pending apply — never executed on `harness-sandbox-test`.** Reported 2026-12-06 at `01:33Z`: the upgrade notebook reported `"no zips there"` in `cap_ops/releases`; `databricks fs ls` returned `"The storage bucket does not exist in AWS"`; and a SQL count on `cap_evals.harbor_trials` hit `DEADLINE_EXCEEDED` against `harness-sandbox-test-ext-s3-…`. No `output.json`, `run-get.json`, `replan.json`, or `post` record exists.

**Browser checks:** Not run (Release X never installed).

**What wasn't tested in X:**
- Live upgrade apply, in-place `ALTER TABLE` (`value_sample_draws` adding `window_start`/`window_end`), and post-apply replan on a real workspace.
- Browser checks for Catalog, Evals, Usage, WP5.2 Value statement export, U1 live-poll, and WP3.8 client display.
- End-to-end live shakedown on real sessions (`cap-faithfulness-sample` non-dry-run, `cap-plan-suite`, `POST /api/cc/benchmarks/prove-uploaded`, Spark frame expression on `started_at`, WP5.2 export on real value-suite gate rows).

---

## Release Y Gate Record: Judge Runtime, Known-Answer Check, and `/review` Blind Human Review — LOCAL TRAIN ONLY (UNPUSHED, NOT INSTALLED)

<!-- source: ~/.cap-dev/tmp/m17/release-y/gate-y1/summary.log -->
<!-- source: ~/.cap-dev/tmp/m17/release-y/gate-y2/summary.log -->
<!-- source: ~/.cap-dev/tmp/m17/release-y/gate-y3/summary.log -->
<!-- source: ~/.cap-dev/tmp/supervisor/packets/evidence/m17-facts.md -->
<!-- source: docs/plan.md -->

**Claim:** Local Release Y train `wip/rely-train` (`50134388d80b065112197fcc73232a50773ed579`, tree `e217d1d1dae68b2fd62caa07da380519fe3d29d7`, Y base `adab558184543d212c29e7302709d25148b1e548`; clean `merge-tree` onto `main` `03467680a797` produces identical tree `e217d1d1`) combines: report-only LLM judge runtime (`cap_judge` model service + kill switch, `cap_evals.judge_scores`, `cap_evals.judge_labels` TF view, injection canaries, `cap-judge-score` Job, HMAC `sample_key` via `cap_faithfulness_hmac`, `faithfulness_item_meta`, 4-level acceptance labels, gap 101), known-answer check (`card.known_answer`, `cap-known-answer` Job), and the `/review` blind human review UI + OBO SQL adapter (`cap_evals.faithfulness_answers`). Local commit only — not pushed, not merged, not installed.

**Gate history (unedited logs):**
- **`gate-y1` (`release-y/gate-y1/summary.log`, 12:53Z–14:00Z, `50134388`):** NOT GREEN due to an unfiltered workspace `terraform test` (`kit.tftest.hcl` passed 85, and the 1 failure was `env_kit.tftest.hcl` missing `-var environment`) plus 5 not-yet-reviewed secret-scan fixture false positives. All other suites passed.
- **`gate-y2` (`release-y/gate-y2/summary.log`, 14:10Z–15:40Z, `50134388`, tree `e217d1d1`) — accepted under owner decision (a) at 15:43Z, M17 GO at 20:36Z, superseded by a fresh `y3` (owner, 20:37Z):**
  - Scope: 75 files changed (`43 bundles/admin/app`, `1 bundles/core/databricks.yml`, `1 bundles/core/resources/model_services.yml`, `1 bundles/evals`, `3 docs`, `6 evals/harbor`, `7 evals/harbor/tests`, `6 infra/terraform/workspace/*`, `4 ops/*`, `3 ops/tests`); 0 outside scope; 0 admin-bundle file changes.
  - Lint & Terraform: `ruff` passed; Terraform `fmt -check` rc=0, `init -backend=false` rc=0, `validate` rc=0, `bundle-vars` **31 passed, 0 failed**; workspace `kit.tftest.hcl` **85 passed, 0 failed**; `env_kit dev` **1 passed, 0 failed**.
  - Upgrade TF-0 & `#147` checks (applied inputs `086fdfd942bd`): 6 of 6 client files identical; `coding_agent_config` body/locals unchanged; exactly 17 reviewed Terraform blocks added, 0 removed; `#147` drop-in check PASS; `trial-env-probe.py` PASS.
  - Adopter-docs hygiene: 0 hits. `config-check`: rc=0, 0 failures.
  - Python tests: `evals/harbor/tests` **1753 passed, 65 skipped** (`398.31s`; `test_integrity.py` alone: **409 passed**); `ops/tests` (py312, 16 chunks): **1820 passed**; `test_bootstrap.py` (py310, 7 chunks): **566 passed**.
  - Dependencies: `package.json` and `pnpm-lock.yaml` unchanged.
  - Admin app: `pnpm install --frozen-lockfile` rc=0, typecheck rc=0, lint rc=0 (`0 errors, 26 warnings`), `lint:ast-grep` rc=0, format rc=0, **1273 tests passed**, build `974ms`; built fonts check PASS.
  - `bundle validate --strict -t kit`: `core`, `admin`, `telemetry` 0 warnings / 0 errors; `evals` 1 warning (scratch folder ACL only) / 0 errors; scratch folder deleted.
  - Job-argv smoke: rc=0, **PASS (31 ok)**.
  - Secret scan (`--no-verify`): 75 tip files (23 findings) vs 56 base files (18 findings), **0 new findings** (5 reviewed false positives: `review.test.ts:181`, `review.test.ts:359`, `review.test.ts:364`, `faithfulness.py:66`, `test_known_answer.py:237`).
  - `EXPLAIN`: 0 changed `.obo.sql` files (`git diff adab5581..50134388 -- bundles/admin/app/config/queries/` empty); `gate-ok-y.py` flagged `EXPLAIN: []` only because of the X-era rule requiring at least one row. Accepted under owner decision (a) at `15:43Z`, M17 verifier GO at `20:36Z`, and superseded by a fresh `y3` run (owner, `20:37Z`).
  - Contracts: 3-way `card.*` keys **42 = 42** (design-E8 v3.8 with `card.known_answer`; app reads 32, 0 bare); E13 parity 59/59 table, 16/16 golden, 17/17 edge, 0 hard-coded reasons.
- **`gate-y3` (`release-y/gate-y3/summary.log`, started 2026-12-06 01:28Z, `50134388`, tree `e217d1d1`):** running at the time of writing with the git-derived `EXPLAIN` checker (`0 changed .obo.sql`); offline sections completed so far include ruff, TF `fmt`/`validate`/`bundle-vars` 31/0, TF-0 (17 blocks) & `#147` PASS, hygiene 0, `config-check` 0, and `evals/harbor/tests` **1753 passed, 65 skipped** (`414.30s`; `test_integrity.py` 409). Any section requiring catalog storage may fail while workspace storage is unavailable.

**What wasn't tested in Y:**
- Not pushed, merged, staged, or applied on any workspace; neither the new `cap_judge` model service (declared in the core bundle) nor the 17 new Terraform blocks (4 tables/views — `judge_scores`, `judge_labels`, `faithfulness_answers`, `faithfulness_item_meta` — plus 13 grants) have run through a live `terraform plan`/`apply` or bundle deploy.
- No live `/review` OBO SQL read/write sitting, no live `cap-faithfulness-sample` HMAC + `faithfulness_item_meta` run, no live `cap-known-answer` run, and no live `cap-judge-score` run (judge tests use a fake model only; `cap-judge-score` defaults to `enabled=false` and `dry_run=true`).
- No live execution of `blindness-warn.py` against a deployed `faithfulness_item_meta` table.
