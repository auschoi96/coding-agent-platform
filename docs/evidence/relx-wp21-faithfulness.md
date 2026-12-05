# WP2.1 faithfulness check (2026-12-05)

Branch `wip/relx-faithfulness`, from the Release W train `34c43555`. Value-proof plan §6 Phase 2. Report only: no verdict or rung reads it.

## What it does
- `cap_harbor/faithfulness.py` samples graded attempts of a measurement in setup x grader cells (20 per cell, seeded) and queues each
  one's instruction and change, scrubbed of run, trial, comparison, model and arm ids and of tokens, in the review queue
  `faithfulness-review`. The record holds a hash of the trial id, so the analysis joins answers back to `harbor_trials` without the
  record carrying the setup or the grader's verdict.
- The analysis counts human yes and no answers only. Per setup: false passes (grader pass, person no) over grader-pass answers, and
  false fails (grader fail, person yes) over grader-fail answers, with exact Clopper-Pearson 95% intervals (stdlib, since the eval venv
  has no scipy). Unsure, unanswered and automated answers are counted apart.
- `gate.py --faithfulness-dataset` writes `card.faithfulness` (format in `label_of`, design-E8 v3.5 §1b). A failed read omits the label
  and logs why; it never stops the gate row.
- Job `cap_faithfulness_sample` (manual, run as cap-eval, `dry_run` parameter). Its manifest goes to `<volume>/<run>/faithfulness/`.
- A re-run with the same seed queues only the attempts not yet in the dataset, so it never adds a second record for an answered
  attempt. When two records share a key, the person's answer counts over an unanswered copy.
- Reads are bounded: a changed file over `quality.MAX_FILE_BYTES` (1,048,576 bytes, the size verify.sh exports up to) is shown as a
  placeholder, and at most that many bytes plus one are read. A changed.txt path that is absolute or leaves the export folder is never opened (`quality.inside_export`, also
  applied in `quality.score`).
- Table: none new. The dataset is an MLflow evaluation dataset, as `integrity_review` is.

## What was run (synthetic data only)
- `evals/harbor/tests/test_faithfulness.py` (new, 30 tests) and the gate tests in `test_gate_baselines.py` (2 new): sampling, blinding,
  Clopper-Pearson closed forms and symmetry, the label format, the join, the human-only counts, the queue spill past the 150 cap, the Job
  dry run, the Job YAML, and that the verdict and rung are identical with and without faithfulness answers.
- `test_measurement_group.py` and `page-sql-contract.test.ts`: the 40-key `card.*` list (design-E8 v3.5).
- `test_value_suite_builder.py`: the answered_by writer guard now names `faithfulness_verdict`.
- `test_quality_review.py`: the path guard, the score guard, the byte cap, and the exported-size boundary of `quality.py` (4 new tests).
- Full `evals/harbor/tests`: 1627 passed, 65 skipped. None of the test files this change touches has a skip marker.
- `ruff check evals/ ops/`: clean.
- App: `server/page-sql-contract.test.ts`: 64 passed.
- Not run: `databricks bundle validate`, any workspace call, any Review Queue or MLflow write.

## What it does not show
- No real numbers. Nothing has been sampled from a workspace run, and no person has answered.
- Interval width at 20 per cell: 0 false passes out of 20 bounds the rate only below 16.8%; 1 of 20 gives [0.13%, 24.87%]. Under 5%
  with zero errors needs 72 answered attempts in the cell (0 of 71 gives 5.06%).
- Known limit, by decision: a sample key already in the dataset is never re-queued. A re-run with the same seed therefore doesn't refill
  queue items that a refused queue call left out. Those need a manual re-queue of their dataset records.
- Blindness is procedural. The review question shows the instruction and the change. Someone who can read `harbor_trials` and compute
  the trial-id hash can still join an answer to its setup.
- `card.faithfulness` reaches a gate row only on a gate run made after the sample is queued, which is after the measurement's own
  first gate. A repair of the `gate` task (passing the run's `job_parameters` explicitly) or a later gate of the comparison carries it.
- `quality.py`'s line counts are unchanged for every file verify.sh exports (at most 1048576 bytes, the cap). A file over the cap, which
  verify.sh never exports, now gets no line counts. The owner's figure was 1,000,000 bytes; that would have changed the counts of
  exported files between 1,000,000 and 1,048,576 bytes, so the cap is the verifier's exact limit.
- The label is per measurement. Pooling across measurements of one suite digest is implemented (`pooled`, the Job's `pool_run_ids`
  report) but is not on the card.
- A grader pass is `reward >= 1` on a valid reward. Attempts with no reward or an invalid one are left out and not counted.
