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

## Acceptance after the deploy
1. The bundles plan shows updates only: the alerts, the Jobs and the dashboard, with no recreate or delete.
2. **Forced fire** (a decision point; run it as `cap-ci`, then restore by dispatching `bundles` on main):
   - deploy `bundles/evals` with an `eval_alert_window_hours` that covers a known flagged row and an `eval_alert_cron` a few minutes out;
   - the email must show the row table, and the next evaluation with no rows must go back to OK;
   - if the rows don't show, keep count alerts and record it here.
3. **Failure email:** run `cap-harbor-regression` with `suite=suites/missing.yaml,agent=oracle,attempts=1`. Its failure email must arrive.
   This spends no tokens.
4. Austin looks at a `cap-scratch-*` preview of the app, which is deleted afterwards.
