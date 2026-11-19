# M16 PR-C: what the admin sees says what's working and what isn't (2026-11-19)

M16 §4 Phase 1 (`docs/plan.md`). Austin cut two items from the approved spec: the `verdictLabel` helper (PR-J renames the verdicts) and the
never-gated alert (the failure emails cover it, and it had no table to read). The build follows the coach's draft, as corrected by the
researcher for the alert emails.

## What changed
- **Colours** (`format.ts` `verdictTone`). Before, `no_detectable_change` was green, so a run whose trials all crashed could look safe.
  Now:
  - green only for `improvement`;
  - amber for `no_detectable_change`, because drops under the MDE can still be there;
  - red for `regression` and `incomplete` (PR-A's verdict);
  - grey for `no_baseline` and anything else.

  Both pages show one legend: "Green: did better. Amber: no drop seen, but a smaller drop could be missed (the row says how small). Red:
  regression, or incomplete (measured too little). Grey: nothing to compare yet." On both pages an amber row says "could miss drops under
  N pts" (`missableDrop`, from the gate's MDE), and a red row shows its first reason.
- **Reasons and the MDE on the pages:**
  - `gate_results.obo.sql` and `canary_latest.obo.sql` read `reasons` and `mde`. The canary reads as-shipped runs only
    (`variant IS NULL`).
  - The Evals page and the Overview's canary rows show "could miss drops under N pts" when amber and the first reason when red, with all
    the reasons on hover. The canary rows also show the valid and excluded trials.
  - `analytics.d.ts` was regenerated as the developer and gained only those two fields per query.
- **Alert emails that list rows** (`resources/alerts.yml`). The three eval alerts return the rows that need attention, not a count:
  - the regression alert returns the run, harness, trigger, verdict, its reasons (cut to 300 characters) and the gate time;
  - the canary-missing alert returns the harness and its last gated run;
  - the infra-errors alert returns the harness and its trial, excluded and rate counts.

  How they're wired:
  - **Evaluation:** no `source.aggregation` (with one, `QUERY_RESULT_TABLE` holds only the aggregate), `comparison_operator:
    IS_NOT_NULL` on the key column, and `empty_result_state: OK`.
  - **Email body:** an HTML `custom_description` with `{{QUERY_RESULT_TABLE}}`, which shows the first 100 rows.
    `custom_template_format: HTML` is set explicitly: the field is Beta and the API applies no default. The kit subscribes email only.
    A Slack or Teams destination would get the raw HTML.
  - **Wording:** the regression email says "worse than its baseline, in pass rate or tokens (the reason says which)".
  - **Filters:** canary-missing and infra-errors now read as-shipped runs only.
  - **Online alerts:** the two stay counts, because their rows would put developers' names and session IDs into email.
- **Failure emails:** `email_notifications.on_failure` to `alert_email` on all five Jobs in `jobs.yml` (one YAML anchor) and on
  `cap-evals-on-change`. A failed change run sends two emails, one from the child Job and one from `cap-evals-on-change`.
- **Dashboard,** through its generator (`~/.cap-dev/tmp/evals-dash/build.py` and `datasets.py`, scratch; it reproduced main's JSON byte
  for byte first):
  - the shared slot (`SLOT`) includes the variant in every dataset the slot filter spans (all of them have a `variant` column, the usage
    view included), so a control or candidate run gets its own rows. It no longer replaces the as-shipped row in "Latest gate result per
    slot", or mixes into its tasks. With no variant the slot string is unchanged;
  - the counter is "Flagged runs (regression or incomplete)".
- **Docs:**
  - the playbook's alert row says what each email lists and that failed Job runs email;
  - the admin README describes the colours;
  - the playbook, `operate.md` and `evals-adjust.md` say that `no_detectable_change` doesn't rule out a drop smaller than its MDE.

## Checks (local)
- **Admin app:** `typecheck`, `lint`, `test` (16 passed, including the new tone, `firstReason` and `missableDrop` cases) and `format`
  all pass.
- **YAML:** `alerts.yml`, `jobs.yml` and `on_change.yml` parse, and the bundle schema (CLI 1.26) has every alert field used:
  `IS_NOT_NULL`, `empty_result_state` (OK), `custom_description`.
- **Dashboard check:** `check.py`'s queries run on harness-deployment for all nine datasets the slot filter spans (`gate` 19, `latest`
  9, `runs` 23, `tasks` 577, `task_summary` 31, `excluded` 44, `integrity` 576, `phases` 2209 and `trial_sessions` 537 rows). The four
  session datasets fail in the check before and after this change: it only qualifies `harbor_` names, not `cap_obs.`.

## Acceptance after the deploy (2026-11-19; #142 merged as `02a0b94`)
### Proven live
- **The deploy:** evals 0 add, 10 change (the 3 eval alerts, the dashboard, the 6 Jobs), 0 delete.
- **A forced fire.** No as-shipped regression or incomplete row exists yet, and the eval tables are append-only, so the fire used
  `eval_canary_missing`, which has the same new shape.
  - A deploy as `cap-ci` from a clean `origin/main` worktree set `canary_missing_hours=1` and an `18:56` cron. Only the 5 alerts changed.
  - The 18:56:24Z evaluation set `eval_canary_missing` to TRIGGERED, which was induced. **Austin saw the email's row table**, with the
    harness and its last gated run.
  - At the same evaluation, `eval_regression`, `eval_infra_errors` and both online alerts read OK on 0 rows. That proves
    `empty_result_state: OK` live on four alerts.
  - A second deploy with the default threshold brought it back to OK at 19:04:27Z. `notify_on_ok` is true, with 1 subscription.
  - The restore (a `bundles` dispatch on main, run 44594900249) put all five alerts back on `0 0 11 * * ?` and the "24 h" name, and the
    post-deploy evals plan was 0 changes.
- **`eval_regression`, validated read-only but not fired:**
  - as shipped, its query returns 0 rows with the 6 columns;
  - with `no_detectable_change` added to its verdict list, it returns 8 rows with `run_id, harness, trigger, verdict, reasons, gated_at`;
    the longest reason is 57 characters, under the 300 cut;
  - its firing is proven only by sharing canary-missing's shape. The first real regression or incomplete run proves it.
- **A failure run.** Run 855282088170543 (`suite=suites/missing.yaml`, oracle, 1 attempt) ended with RUN_EXECUTION_ERROR at 18:54:47Z.
  - Task results:
    - harbor FAILED;
    - `mlflow_run` FAILED ("No rows");
    - gate UPSTREAM_FAILED;
    - the other tasks had nothing to do.
  - It left 0 rows in the eval tables and 0 MLflow runs (the verifier). Its only trace is an empty `harbor_runs/job-855282088170543`
    folder, left in place.
  - The live Job settings have `on_failure` with 1 recipient.
- **This morning's 11:00:32Z trigger** of `eval_canary_missing` was Codex alone. Codex last gated 2026-11-18 07:57Z, its nightly was paused
  by hand, and #138's `harness <> 'codex'` hadn't deployed yet. An expected one-off.

### Confirmed by Austin (2026-11-19)
- The `notify_on_ok` email (19:04Z) arrived.
- The failure email for run 855282088170543 arrived.
- The command center reads right: amber for `no_detectable_change`, the "could miss drops under N pts" line and the legend. It was
  redeployed at 18:47Z, after the merge, so it replaced the scratch preview.

No API shows whether an email was sent: the Jobs and alerts APIs expose no delivery, and `system.access.audit` had 0 notification, email
or alert rows since 18:40Z. So Austin's inbox is the evidence for the emails.

**#142's acceptance is closed.** The only part still unproven is `eval_regression` firing on a real regression or incomplete row; none
exists yet.
So Austin's inbox is the evidence.
