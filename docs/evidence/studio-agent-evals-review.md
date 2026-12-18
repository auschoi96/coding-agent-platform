# Studio and Evals verification

## Customer workflow

Evals opens with the Study Studio conversation. A goal and an existing agent
are sufficient to start. Accepting a design is a separate decision from saving
an editable draft. The study keeps the business question, named metrics, units,
thresholds, counterexamples and independent checks. A metric filter shows which
cases use each requirement. Report-only measures describe trade-offs.

The interview supports saved suites, preparation and setup proposals. A setup
proposal remains subject to revision, readiness, identity and lock checks.
The operator reviews proof, installation, launch and spending decisions.
Manual setup is still available. The Studies, Benchmarks, Runs and Compare
views let a reader inspect or reuse the work without creating another study.

The six Harbor Hub examples start editable requests. Selecting an example
does not send a message or import, install or execute a public task.
Public benchmark scores are outside the evidence for a customer's decision.

## Interpreting results

A first eligible result has its own report, observed coverage and reference
identity. The accepted baseline is unchanged. For two setups, the comparison
uses matching task names and full checksums. A missing score or an
uninterpretable interval is separate from a measured zero. The results
conversation receives a limited projection of the verified readout, including
configuration and MCP usage when available. A configured tool or a recorded
call alone cannot establish a completed answer or downstream workflow.

### Comparison evidence

The Harbor gate adds one label, `card.compare_v1`, to the existing label map.
Its sorted arrays hold run-bound hashes for canaries, quarantined tasks,
confirmed behavior findings, fallback attempts and cleared scanner observations.
The gate's scoring, thresholds, eligibility and baseline decisions are unchanged.
No reviewer identities are included. The Compare query reads the gate and
trial records under the caller's permissions. It does not read review files.

- Recompute task identity, included attempts, integrity evidence and aggregate
  counts. Preserve the exact fallback exclusions from the gate. Compare the
  aggregate pass rate before excluding isolated behavior findings from the
  reference denominator.
- Verify the suite digest over distinct, sorted non-canary checksums. Support
  multiple canaries and separate names for identical content. Keep canaries
  out of scores. Never infer roles from task names.
- Reject duplicate latest decisions or missing arms for the whole measurement.
  Reconcile membership in both directions against recorded trial comparison and
  setup labels. Trials without a scoring decision cannot silently disappear.
  Check gate timestamps across the available sources. A recorded paired count
  comes from task movement, since the general task count includes canaries.
- Run Detail and the direct configuration comparison consume the same verified
  task counts as Compare. They do not reconstruct counts from the earlier
  per-task query, which can include fallback failures. Stale, unavailable or
  mismatched evidence stays unscored.
- For older results, a full-set digest needs evidence of the writer convention.
  The per-trial configured auxiliary services label was introduced in
  `harbor_job.py@0e054aff` after the digest change in
  `cap_harbor/results.py@1e4eb402`. A single omitted checksum can also be
  verified directly. Unsupported historical cases include ambiguous canary
  sets, unrecorded human findings and nonzero fallback counts without attempt
  identities. Compare explains when a task cannot be verified. It never
  reconstructs trial identities from truncated display prose.
- Preserve explicit zero values. Withhold absent or inconsistent evidence.
  A later flagged scan needs a new gate decision.

## Checks before release review

The revised app suite passed 3,283 tests across 210 files with one expected failure.
TypeScript, formatting, structural lint and production builds passed. ESLint
reported warnings and no errors. Forty focused Harbor tests passed, including
the gate's actual output for a six-finding comparison and a cleared fallback.
The output was captured locally using fake Spark and MLflow services.
All 611 bootstrap tests passed in complete disjoint partitions on Python
3.12 and Python 3.10. The partitioned runs followed an earlier run reaching
its time guard without reporting a failed assertion.

An offline Chromium run exercised nine flows at 1440, 390 and 320 pixels.
All 27 passed with 183 assertions, no unexpected requests or page errors,
and no page-level horizontal overflow. These checks included a simulated
two-turn interview, preserving unsent edits, history navigation, reuse,
first-result coverage, comparing tasks and switching same-model runs.
The browser used synthetic responses and no live credentials.

The changed query was described by AppKit and executed read-only on Databricks
SQL. The prior eight-project measurement reconciled to 14 of 16 passes in
each setup. A second query used only inline synthetic fixtures with two
canaries, six confirmed findings and a reviewed fallback in each setup.
It reported 114 of 114 for the reference and 114 of 120 for the candidate
and withheld the arm carrying evidence from a different run. Neither check
wrote evaluation rows. These are consistency checks on the comparison, with
no new agent evaluation, model-use claim or claim of improvement.

An independent review identified a setup with trials but no scoring decision
being omitted, and a Run Detail table that counted excluded fallback failures.
The fixes have local SQL regressions and thirteen route regressions. A
production component mount now shows current at 4/5 and candidate at 3/3
despite a conflicting 3/5 result in the unused historical query. Missing
decisions, stale reads and mismatched identities remain unavailable. A
read-only SQL fixture on Databricks returned the same 4/5 and 3/3 counts and
withheld the whole measurement containing an unjudged candidate.

A subsequent review reproduced a candidate being substituted for current when
current was outside the loaded page. Study grouping now assigns the reference
role only to the actual current arm. With current unavailable, the direct
configuration comparison asks for an explicit pair rather than selecting one
implicitly. A deliberately selected candidate pair remains descriptive. A
verified task with zero counted attempts is retained as unscored and no longer
discards the other verified task rows. Missing attempts are not measured
failures.

The suite and harness metric tables preserve observed values without
computing reference differences when current is absent. Task and check
drawers resolve their selected row from the evidence currently on the page;
they do not retain an earlier score after its evidence is withheld.
For a historical standalone run, the recorded per-metric interval remains
available when it matches the run and its exact scoring timestamp. The
mounted Run Detail tests distinguish that case from an off-page current arm
and reject an interval from another run or scoring decision.
