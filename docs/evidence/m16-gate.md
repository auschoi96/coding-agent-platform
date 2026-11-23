# M16 PR-J: the gate rewrite

PR-J comes in three PRs, each merged before the next (docs/plan.md M16 PR-J; the plan keeper's ruling, 2026-11-23):
- **slice 0:** named baselines;
- **J1:** the statistics and the verdict ladder;
- **J2:** baselines, pairing the arms, and the comparison table.

Session `coding-agent-platform-27` builds it.

## PR-J slice 0: a named baseline must match the run

### Why
With `baseline_run_ids` set, the gate took the named runs with no check (`gate.py`, the `baseline_run_ids` branch). Problems it could
pass silently:
- a named run from another suite, harness, effort or Harbor version was pooled, and the verdict compared unlike runs;
- a run the gate had judged incomplete could be named, against the rule that an incomplete run is never a baseline;
- across two models, the token checks compared prompt sizes that differ for reasons other than the change, and a "regression" from them
  overrode the verdict.

### What changed
**`gate.py`** gets `MUST_MATCH = (suite_digest, harness, reasoning_effort, harbor_version)`: M16 §3.4's must-match fields, as far as
`harbor_trials` records them. Nulls compare equal.
- **Not checked, since nothing records them:** sandbox resources and image digest. A pass doesn't cover them; recording them is a
  Terraform column change, for another PR.
- **`UNDER_TEST` = model, variant, policy_digest, harness_version, skills, mcp_servers.** These may differ: naming a baseline is how a
  candidate is compared. The playbook's section 6 step 3 compares `skill:<name>@v<N+1>` with `@v<N>`, and `kit-admin` operate.md
  compares "a candidate against the current default" (another model).
- `named_baseline_notes` returns gaps, each making the verdict Incomplete through the same path as `incomplete(...)`'s:
  - a named run that differs in a must-match field (the message names the field and both values; a suite difference gives both task
    counts, since a run where a task never started has another digest; a null `harbor_version` says the run predates the label);
  - a named run with no trials;
  - a named run the gate judged incomplete.
- `named_baseline_notes` also returns notes, which don't change the verdict:
  - which under-test fields differ (the check `kit-admin`'s evals-adjust.md asks admins to do by hand);
  - a named run the gate judged a regression, which is the admin's choice and so is said, not silently used.
- `models_differ`: across model services, the context and initial-context checks are skipped, with a reason naming both models.
- `--print-only`: computes and prints the verdict and report and writes nothing (no MLflow tags or metrics, no row). It's for re-gating a
  recorded run, whose own verdict stays. `--results-table` is required without it. It's needed for this proof and for J1's acceptance.
  - It reads the experiment with `get_experiment_by_name` and fails if it's missing, because `set_experiment` would create one (the
    verifier's catch).
  - Like a normal gate run, it first waits for the trials' gateway usage rows, up to `--wait-minutes` (45 by default). That's a read;
    a recorded run's rows have already landed, so it doesn't wait in practice.

**Docs:**
- the regression alert's text (`bundles/evals/resources/alerts.yml`): an Incomplete can mean a named baseline that doesn't match;
- the admin playbook: section 6 step 3, and the gate paragraph in section 7.

`kit-admin` has no edit: operate.md's recipe (the last nightly run as the baseline) shares the must-match fields.

**Exposure:** the eval Jobs' `baseline_run_ids` defaults to empty, so the canary and change runs never set it. Only a manual run naming a
baseline sees the new rule.

### Tests
`test_gate.py`, known answers:
- a matching named run;
- each must-match field differing, with its message;
- a suite difference with task counts;
- nulls equal;
- a mixed named run;
- under-test fields differing (a note, no gap);
- no trials;
- a run judged incomplete;
- a run judged a regression (a note);
- two named runs, one bad;
- the token skip across models;
- `--print-only` and `--results-table` handling;
- end to end, `gate.main` on a fake Spark and MLflow that record every write, with `--print-only` and a named baseline, asserting the
  printed report each time:
  - a matching baseline: `no_detectable_change`, the baseline `job-1`, no Incomplete reason, the statistics in the report, no write;
  - another suite: `incomplete`, led by "named baseline job-1 differs from this run in suite_digest", no write;
  - another model: the token checks are skipped with their reason, the under-test note names the model, no context ratio, no write.
- Mutation probes, each failing the test it should, with all passing once restored:
  - dropping the print-only return;
  - `set_experiment` in print-only;
  - gaps without the Incomplete override;
  - the token checks not skipped across models.

Locally, in a clean env with Harbor v0.26.0: **311 passed, 49 skipped** (the GNU-coreutils verifier tests, which run on CI). Ruff
0.15.0 is clean.

### Reviews (each verdict in hand before it was counted)
| When (2026-11-23 UTC) | Reviewer | On | Verdict |
|---|---|---|---|
| order | plan keeper | PR-J vs PR-I2 | PR-J first, as slice 0 / J1 / J2; `accepted.yaml` from the checkout |
| design | plan keeper | the field list | the lead's list (model and variant free); sandbox resources and image digest noted as unchecked; a named regression is a reason |
| design | coach | the field list | variant free; argued for model, which operate.md's model-candidate recipe settles; shipped components must not pass silently (the under-test note) |
| design | verifier | facts | the fields right; must-fix: the token checks across models (M1) and a named run judged incomplete (M2); should-fix: the partial-run digest, the alert text, docs, tests. All in this PR |
| code | verifier | the implementation | must-fix: `--print-only` created a missing experiment through `set_experiment`, and the test didn't prove "writes nothing" end to end. Should-fix: say that print-only waits for usage rows. Fixed, with the end-to-end test and two mutation probes |
| code, second pass | verifier | the fix | the harness isn't vacuous (its own probe ran the gate through it), but the test didn't assert the verdict. Go once the verdict, suite-mismatch and model cases assert through main: done, plus two more mutation probes |

### Proof on Databricks
Pending: a one-time `--print-only` re-gate, as cap-eval, of a recorded run:
- against a named baseline from another suite (expected: Incomplete, "differs in suite_digest");
- against a matching one (expected: no gap).
