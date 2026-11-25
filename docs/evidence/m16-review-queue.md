# M16: the integrity review queue filled up (2026-11-25)

## What broke
Since PR-K row 2's re-run (Job run `1021469759198906`, 2026-11-24 21:26Z), every run of `cap-harbor-regression` has read FAILED.
Night 2's nightly (`999841219195645`) is one of them, though its gate read Safe. In each, the `review` task failed after 8m20s with
`TimeoutError`, in `add_review_queue_items` (`cap_harbor/review.py:109`). `cap-evals-on-change` starts the regression Job as a
`run_job_task`, so every after-change run would read FAILED too. The gate doesn't wait for `review`, so verdicts were unaffected.

## Why
- **The queue is full.** `integrity-review` holds 150 items, all PENDING (`~/.cap-dev/tmp/m16-lane/review-timeout/count.out`). None
  has been reviewed since the first, on 2026-11-15.
- **Every add past that is refused:**
  - a raw `items:batchCreate` answers `429 Too Many Requests`, `RESOURCE_EXHAUSTED: Queue rq-342b7675-…` (`raw-debug.log`; the CLI
    cuts the rest of the message);
  - the refusal held for hours (the failed adds right after the dataset merges at 23:08Z on 11-24 and 07:47Z on 11-25, and the probes after 08:00Z), so it's a
    cap, not a rate;
  - adds went through until the queue reached 150 and were refused after it (`add_each.out`, then `count.out`'s 150), consistent with
    a 150-item cap. The step from 147 to 150 is inferred from those two;
  - the public docs give no number. An internal ticket mentions an all-or-nothing queue-limit check.
- **Why it looked like a timeout:** the trace's last frames are `databricks/sdk/retries.py:71`, inside MLflow's first attempt. The
  Databricks SDK under MLflow retried the 429 as a rate limit, for its client's window. MLflow sets that window from
  `MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT`, 500 s by default, when it first creates the client (`get_workspace_client`, an
  `lru_cache`, `mlflow/utils/rest_utils.py:324-350` at 3.17.2). That's the 8m20s.
- **What filled it:** every record in `cap_evals.integrity_review` (172 on 2026-11-25) was flagged for `network` alone, meaning
  package installs and web fetches. On the calibrated suite those flag about 1 trial in 3 (`m15-calibration.md`), so about 10 a night
  reached the queue.
- **Ruled out:**
  - batch size: a batch of 14 went in on 11-18, and one of 12 at 21:14Z on 11-24;
  - record size: each record's inputs are at most 3.5 KB;
  - the ID format and the dataset ID;
  - the dataset table: its history is plain appends;
  - the service itself: list calls, and re-attaching an existing item, answer in about 1 s.

## The diagnostic writes, as the developer (2026-11-25)
- **Before:** Austin first stopped a one-record add ("doesn't want to take this action right now"). He then said "yes fix the review
  task", and these ran after that.
- **Re-attaches:** one item already in the queue was re-attached, which the API keeps as it is.
- **Adds of night 2's records, which that nightly had meant to queue:**
  - 1 record, which went in;
  - 12 in one call, refused;
  - then one at a time: 3 went in, taking the queue from 147 to 150, and the other 9 were refused.

  So 4 of night 2's 13 records are in the queue, added by the developer, all network-only.
- **Two more refused adds:** one raw call (`raw-debug.log`) and one with a 20 s window (`bounded_add.out`, below). They changed
  nothing.

## Austin's decision (2026-11-25): "Skip network-only"
- **What gets queued:** a trial only if it has a suspicious finding other than `network` (`grader_probe`, `credential_probe`,
  `workspace_access`, `test_hook`, or any rule added later).
- **Network-only trials:** they stay in `harbor_integrity` and on the dashboard's Integrity page, but no person reviews them, so a
  reviewer can't mark one hack for the gate's review repair.
- **The cleanup:** the queue's network-only pending items are removed once. Their dataset records stay.
- **A full queue** stops the task fast with a clear message.

## The change (`evals/harbor/cap_harbor/review.py`)
- **`UNREVIEWED = {"network"}` and `for_review(rows)`:** the rows whose `suspicious_rules` hold any other rule, and the count left
  out. `main()` prints both.
  - `network` is always suspicious, never a hack, and only suspicious-verdict trials reach the dataset. So this is the same test as
    #214's `rule <> 'network'` over a record's findings.
- **`bound_retries()`, `main()`'s first line:** it sets `MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT` to 60 unless the environment
  sets it. A refusal then gives up after about 60 s, not 500 s.
  - **Shown locally against the full queue:** with the variable at 20, the add raised `TimeoutError` after 21.8 s, caused by
    `ResourceExhausted` (`error_code=RESOURCE_EXHAUSTED`; `bounded_add.out`).
  - **Why not `disable_429_retry()`:** it only drops 429 from MLflow's own retry loop. The SDK's retry inside it ran the 8m20s.
  - **Why not a count of the queue first:** whether reviewed items count toward the limit isn't known, and two concurrent `review`
    tasks could both pass a check. The bounded retry covers both cases.
- **`enqueue()`:** a `TimeoutError` caused by `RESOURCE_EXHAUSTED` becomes `RuntimeError("integrity-review is full: …")`. Any
  other timeout is raised as it is.
  - It takes the review-queue module as an argument, so a fake stands in for it in tests.
- **Limits:**
  - **The window applies to every MLflow call in the task,** so a transient error gets 60 s of retries, not 500.
  - **A refused run's records stay merged in the dataset but unqueued,** and a later run doesn't pick them up: it queues only its own
    trials. #214 counts them as pending. **The repair:** once the queue has room, repair that run's `review` task (or run `review.py`
    with its `--run-ids`). The error says so. Re-adding records already in the dataset is safe: an existing record keeps its ID, and an
    existing item keeps its status.
  - **A slow but legitimate call over 60 s** now raises a plain `TimeoutError` where it would have had 500 s.
  - **The window isn't proven in the Job, only locally.** The wheel's entry point (`cap_kit_evals/__init__.py`) runs the script with
    `runpy` and imports no MLflow first, and MLflow creates its SDK client lazily, at the first call. If the serverless runtime ever
    created that client earlier, a refusal would take 8m20s again, but it would still end as the same clear error, since that comes
    from the cause, not the time.
  - **A trial rescanned with new findings gets a second record,** and both records are queued, since `enqueue` selects by
    `trial_id`. Stored rows aren't rescanned (Austin, 2026-11-25: "no").
  - **The add path isn't exercised by the proof:** no run in the volume has a suspicious trial with a rule other than `network`. The
    call itself is unchanged, and the developer's adds above took 1.3 s.
  - **The command center** (`review_pending.obo.sql`, M17's #214) shows the 172 network-only records as pending until #214 merges.
    #214 merged as `0598099`.
  - **With dev's nightly paused, no scheduled run exercises the fix in the Job.** Step 4's repair run exercised it once.

## Tests (written first)
- **`for_review`:**
  - network alone, no rules, or `None` is left out;
  - network with `grader_probe`, `credential_probe` alone, or a rule it doesn't know, is queued;
  - the count left out is right.
- **`enqueue`, against a fake review-queue module:**
  - it adds the wanted records;
  - a full queue's `TimeoutError` is a clear `RuntimeError`;
  - another timeout is raised as it is.
- **`bound_retries`:** it sets 60 when the variable is absent and keeps an explicit value. A source-order test checks it comes before
  `import mlflow` in `main()`.

**Results:**
- **Red run:** the 6 new tests fail on main's code (`b5b8ac9`; `review-timeout/red-on-main-2.out`), for the missing features. One
  existing test also failed there, because the copy had no `kit-tests`.
- **The whole suite:** 694 pass, 49 skipped. ruff is clean.
- **Mutants:** 8 of 8 killed, with a control of 6 passed (`review-timeout/mutate.py`, `mutants.out`):
  - network reviewed again;
  - every row queued;
  - any timeout called a full queue;
  - a full queue not named;
  - the window never set;
  - an explicit window overridden;
  - `main()` without the bound;
  - the old 500 s window.

  Earlier tries had a filter that missed tests, so a control failed or a mutant survived. They weren't counted.
- **The first draft** checked the queue's count against a constant 150. The verifier, the plan keeper and M17's verifier questioned
  it (reviewed items, races, records merged but never queued), so it was replaced by the bounded retry.

**Reviews:**
- **Round 1:** the verifier, the coach, the plan keeper and M17's verifier. That led to the redesign above and the disclosure of the
  diagnostic writes.
- **Round 2:**
  - **The plan keeper:** go.
  - **The verifier:** go, after doc fixes: the `--trials-table` in step 3, the repair, the dated refusals, the inferred step, and the
    60 s risk.
  - **The coach:** the doc first; record the Job-side window as unproven; name the repair; Austin's explicit go on the cleanup.
  - All of those are done. **Austin, 2026-11-25:** "Yes, as developer (Recommended)" for the cleanup.

## Proof expectations (committed before the code)
1. **The deploy:** the merge deploys `bundles/evals` with its six wheel Jobs, then a 0/0/0 re-plan in all four bundles.
2. **The cleanup, with Austin's go, as the developer:** remove the queue's pending items whose records were flagged for `network`
   alone. Before it the queue holds 150, all of them that kind, so after it the queue holds 0.
3. **A one-time submit of `review.py` as cap-eval** on night 2's run (`--run-ids job-999841219195645`), with the new wheel and
   the nightly task's own arguments, `--trials-table` included:
   - it prints 13 suspicious trials that passed, 13 of them flagged only for network and not queued (18 suspicious in all; only the
     13 that passed count);
   - it succeeds;
   - it adds nothing.
4. **The next nightly's `review` task:** it succeeds.

Any other outcome fails the proof.

## Proof: **passed** (2026-11-25); step 4 amended, then passed by a repair run in the Job
#215 merged as `70e86ee`, with the team's go and green CI. M17 was messaged before the merge.
1. **The deploy** (bundles run `45652740563`): evals 0/6/0, the six wheel Jobs, now on `cap_kit_evals-0.1.0+eefdf4ae566d`. The
   required re-plan was 0/0/0 in all four bundles. **Passed.**
2. **The cleanup**, as the developer, with Austin's "Yes, as developer (Recommended)" (`review-timeout/cleanup.py`, `cleanup.out`):
   - before it, 150 items, all PENDING, every one a record of the 172 network-only records in the dataset;
   - 150 removed, 0 kept;
   - after it, 0 items.

   The dataset still holds its 172 records (`dataset-after-cleanup.out`). **Passed.**
3. **The one-time submit as cap-eval** (`492111672590555`, `proof-run-id.txt`; `submit-review-proof.json`, `proof-review.out`):
   - `review.py` ran from the deployed wheel, with the regression Job's own `review` arguments and environment, and its `run_as`
     (`runas-check.out`). Only `--run-ids` (night 2's) and the timeout (1800 s, the Job's is 900) differed;
   - it printed "13 suspicious trials that passed, 13 of them flagged only for network, not queued";
   - it succeeded in 92 s, and the queue still holds 0 (`count-after-proof.out`). **Passed.**
4. **The next nightly's `review` task: amended, then passed by a repair run.**
   - **Amended 2026-11-25** (expectation committed in `acfc5f3`): Austin paused dev's nightly and after-change run ("Pause both"),
     since they served only the kit's own development, and said to simulate such runs instead. So no nightly will run this step.
   - **The substitute is step 3:** `review.py` from the deployed wheel, with the Job's arguments, environment and `run_as`. But it
     ran as a one-time submit, not as the `review` task inside the regression Job, and with a 1800 s timeout against the Job's 900 s.
   - **Then run on the Job's path instead, and passed (2026-11-25):** a repair of night 2's failed task (`jobs repair-run`,
     `rerun_tasks: ["review"]` on `999841219195645`, repair `879671564310765`), approved by Austin after auto mode first refused it.
     - That's the `review` task inside the regression Job, with its own dependencies, 900 s timeout and `run_as`, on the deployed
       wheel. It's also the repair the full-queue error names.
     - It printed "13 suspicious trials that passed, 13 of them flagged only for network, not queued". Only the new code prints that.
     - It succeeded in 64 s (task run `174121246047990`), and night 2's run now reads SUCCESS (`review-timeout/repair-result.out`).
       **Passed.**
