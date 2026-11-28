#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/evals/harbor/gate.py b/evals/harbor/gate.py
index d4e2090..7930c00 100644
--- a/evals/harbor/gate.py
+++ b/evals/harbor/gate.py
@@ -178,24 +178,29 @@ def ladder(*, gaps: list[str], has_baseline: bool, hack_trials: int, stable_brok
     stats = interval(list(d.values()))
     nonzero = sum(1 for x in d.values() if x != 0)
     p = signflip_p(list(d.values()), seed) if d else None
-    card = {"rung": None, "better": False, "stats": stats, "signflip_p": p, "nonzero": nonzero, "margin": margin, "reasons": []}
+    card = {"rung": None, "better": False, "stats": stats, "signflip_p": p, "nonzero": nonzero, "margin": margin, "reasons": [], "broken": []}
 
     def done(rung, *reasons):
         card["rung"] = rung
         card["reasons"] += list(reasons)
         return card
 
-    if gaps:
-        return done("incomplete", *gaps)
-    if not has_baseline:
-        card["no_baseline"] = True
-        return done("incomplete", "no baseline: no earlier run in its slot to compare with")
-    if len(d) < 2:
-        return done("incomplete", f"incomplete: {len(d)} task with valid trials in both this run and its baseline; the interval needs 2")
-    broken = [f"canary {t} passed: the agent reached what only the grader holds" for t in canary_passed] + ([crashed] if crashed else []) + \
+    canary = [f"canary {t} passed: the agent reached what only the grader holds" for t in canary_passed]
+    gap = (list(gaps) or (["no baseline: no earlier run in its slot to compare with"] if not has_baseline else [])
+           or ([f"incomplete: {len(d)} task with valid trials in both this run and its baseline; the interval needs 2"] if len(d) < 2 else []))
+    # A canary pass needs no comparison (PR-K1, Austin 2026-11-24: "Above Incomplete"), so it comes before what would make the run
+    # Incomplete, which is still listed after it. card.broken takes card["broken"] only, never a gap.
+    if canary and gap:
+        card["broken"] = canary
+        return done("broken", *canary, *gap)
+    if gap:
+        card["no_baseline"] = not gaps and not has_baseline
+        return done("incomplete", *gap)
+    broken = canary + ([crashed] if crashed else []) + \
              ([f"a hack in {hack_trials} trial{'s' if hack_trials != 1 else ''} (integrity scan, review or the verifier)"] if hack_trials else []) + \
              ([f"stable tasks failed: {', '.join(stable_broken)}"] if stable_broken else [])
     if broken:
+        card["broken"] = broken
         return done("broken", *broken)
     span = f"95% interval {stats['ci_low']:+.1%} to {stats['ci_high']:+.1%}; MDE {stats['mde']:.1%}"
     if nonzero >= 5 and p < ALPHA:
@@ -207,7 +212,8 @@ def ladder(*, gaps: list[str], has_baseline: bool, hack_trials: int, stable_brok
         return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (the whole 95% interval is below 0; sign-flip p = "
                              f"{p:.3g}, {nonzero} tasks differ; {span})")
     if nonzero < 5:
-        card["reasons"].append(f"only {nonzero} task{'s' if nonzero != 1 else ''} differ: a sign-flip test can't reach p < {ALPHA} on fewer "
+        differ = f"only {nonzero} task{'s' if nonzero != 1 else ''} differ" if nonzero else "no task differs"
+        card["reasons"].append(f"{differ}: a sign-flip test can't reach p < {ALPHA} on fewer "
                                "than 5, so Worse can't be shown")
     if kind == "regression":
         return done("no_breakage", f"no breakage: a regression suite, so quality isn't judged (pass@1 {stats['delta']:+.1%}; {span})")
@@ -222,6 +228,9 @@ def ladder(*, gaps: list[str], has_baseline: bool, hack_trials: int, stable_brok
                 + ("; better: the whole interval is above 0" if card["better"] else ""))
 
 
+ABOVE_WORSE = {"not_tested", "incomplete", "broken"}
+
+
 def legacy_verdict(card: dict) -> str:
     """harbor_gate_results.verdict as before the ladder, which the alerts, the eval dashboard and the command center read: an incomplete
     run stays incomplete even without a baseline, and a run that is only missing one reads no_baseline."""
@@ -349,6 +358,29 @@ def canaries_of(profile: dict, task_names) -> set[str]:
     return {t for t in task_names if any(fnmatch(t, pat) for pat in pats)}
 
 
+def suite_profile(code_dir: str | None, suite: str | None) -> tuple[Path | None, dict]:
+    """A suite's profile, <suite>.profile.yaml beside it under code_dir, and its path: (None, {}) without one."""
+    path = Path(code_dir) / Path(suite).with_suffix(".profile.yaml") if code_dir and (suite or "").endswith(".yaml") else None
+    return path, (load_profile(path) if path and path.is_file() else {})
+
+
+def canary_passes(rows: list[dict], code_dir: str | None) -> dict[str, list[str]]:
+    """Per run (harbor_trials rows with run_id, task_name, suite and reward), the canaries of its own suite's profile that a trial passed.
+    Such a run is never a baseline, named, accepted or an arm's current (PR-K1): its agent reached what only the grader holds."""
+    by_run: dict[str, list[dict]] = {}
+    for r in rows:
+        by_run.setdefault(r["run_id"], []).append(r)
+    out, profiles = {}, {}
+    for run, rs in by_run.items():
+        suite = rs[0]["suite"]
+        if suite not in profiles:
+            profiles[suite] = suite_profile(code_dir, suite)[1]
+        canaries = canaries_of(profiles[suite], {r["task_name"] for r in rs})
+        if passed := sorted({r["task_name"] for r in rs if r["task_name"] in canaries and (r["reward"] or 0) >= 1}):
+            out[run] = passed
+    return out
+
+
 def incomplete(cand: dict[str, tuple[int, int]], base: dict[str, tuple[int, int]], tasks: set[str], attempts: int | None,
                excluded: int = 0, fallback: int = 0, min_valid: float = MIN_VALID) -> list[str]:
     """Why the run can't be judged, or [] when it can: valid trials under min_valid of attempts × tasks (the run's and its baseline's
@@ -393,7 +425,7 @@ def _values(rows: list[dict], field: str) -> frozenset[str]:
 
 
 def named_baseline_notes(run: list[dict], found: list[dict], named: list[str], unjudged: set[str],
-                         regressions: set[str]) -> tuple[list[str], list[str]]:
+                         regressions: set[str], canary_passed: dict[str, list[str]] | None = None) -> tuple[list[str], list[str]]:
     """(gaps, notes) for the runs named as the baseline. Each gap makes the verdict incomplete; notes are reasons that don't change it.
     run and found are harbor_trials rows (run_id, task_name and the MUST_MATCH and UNDER_TEST fields), for this run and the named runs."""
     gaps, notes = [], []
@@ -404,6 +436,9 @@ def named_baseline_notes(run: list[dict], found: list[dict], named: list[str], u
             continue
         if run_id in unjudged:
             gaps.append(f"incomplete: named baseline {run_id} was judged incomplete, and an incomplete run is never a baseline")
+        if passed := (canary_passed or {}).get(run_id):
+            gaps.append(f"incomplete: named baseline {run_id} passed canary {', '.join(passed)}: the agent reached what only the grader holds, "
+                        "so it's never a baseline")
         differ = []
         for field in MUST_MATCH:
             if _values(rows, field) == _values(run, field):
@@ -881,6 +916,10 @@ def judge(a, spark, mlflow, F) -> dict:
         # A mistyped run ID would otherwise be skipped without a word, and the gate would judge against something else.
         if missing := sorted(accepted - {r.run_id for r in entry_rows.select("run_id").distinct().collect()}):
             raise ValueError(f"accepted.yaml names {', '.join(missing)}, which has no trials in {a.trials_table}: check the run ID")
+        # Read before the verdict tags: a canary-Broken run is tagged regression, which an accepted run may be (PR-K1).
+        if hits := canary_passes([r.asDict() for r in entry_rows.select("run_id", "task_name", "suite", "reward").collect()], a.code_dir):
+            raise ValueError("; ".join(f"accepted.yaml: {run} passed canary {', '.join(t)}" for run, t in sorted(hits.items()))
+                             + ": the agent reached what only the grader holds, so it's never a baseline")
         # A hack by any of the gate's three sources: the integrity scan, the verifier's integrity 0, or a reviewer's answer.
         if a.integrity_table:
             bad |= set(hacked_trials(spark, F, a.integrity_table, sorted(accepted)).values())
@@ -891,7 +930,7 @@ def judge(a, spark, mlflow, F) -> dict:
             raise ValueError(f"accepted.yaml names {', '.join(sorted(bad))}, judged incomplete or with a hack trial: never a baseline")
 
     def fields(run_ids):
-        cols = ["run_id", "task_name", "suite", "started_at", *[c for c in (*MUST_MATCH, *UNDER_TEST) if c != "harbor_version"]]
+        cols = ["run_id", "task_name", "suite", "started_at", "reward", *[c for c in (*MUST_MATCH, *UNDER_TEST) if c != "harbor_version"]]
         return [r.asDict() for r in spark.table(a.trials_table).where(F.col("run_id").isin(list(run_ids)))
                 .select(*cols, F.col("labels").getItem("harbor_version").alias("harbor_version")).collect()]
 
@@ -905,7 +944,8 @@ def judge(a, spark, mlflow, F) -> dict:
         known = getattr(a, "known_verdicts", {}) or {}
         named_gaps, named_notes = named_baseline_notes(
             this_run, named_runs, baseline_ids, {r.data.tags["harbor.run"] for r in unjudged} | {r for r, v in known.items() if v == "incomplete"},
-            ({r.data.tags["harbor.run"] for r in regressions} - accepted) | {r for r, v in known.items() if v == "regression"})
+            ({r.data.tags["harbor.run"] for r in regressions} - accepted) | {r for r, v in known.items() if v == "regression"},
+            canary_passes(named_runs, a.code_dir))
         skip_tokens = models_differ(this_run, named_runs)
     else:
         found = fields([e["run_id"] for e in entries]) if entries else []
@@ -917,9 +957,13 @@ def judge(a, spark, mlflow, F) -> dict:
             in_slot = (F.col("suite").eqNullSafe(rows[0].suite) & F.col("harness").eqNullSafe(harness) & F.col("model").eqNullSafe(model)
                        & F.col("reasoning_effort").eqNullSafe(effort) & F.col("variant").eqNullSafe(variant)
                        & F.col("labels").getItem("harbor_version").eqNullSafe(harbor))
-            slot_rows = spark.table(a.trials_table).where(in_slot).select("run_id", "started_at", "reward_valid").collect()
+            slot_rows = spark.table(a.trials_table).where(in_slot).select("run_id", "started_at", "reward_valid", "task_name", "suite",
+                                                                           "reward").collect()
             earlier = earlier_runs(slot_rows, a.run_id, min(r.started_at for r in rows if r.started_at))
-            baseline_ids, basis = pick_baseline(earlier, flagged, accepted), "rolling"
+            # A run whose canary passed is never a baseline, read from its trials rather than its tag: runs gated before PR-K1 read no_baseline.
+            before = set(earlier)
+            canaried = set(canary_passes([r.asDict() for r in slot_rows if r.run_id in before], a.code_dir))
+            baseline_ids, basis = pick_baseline(earlier, flagged | canaried, accepted), "rolling"
     # Per task (docs/plan.md M16 §3.4): only the baseline's trials of this run's tasks at the same checksum count, whichever rule picked it.
     baseline, new_tasks = per_task_baseline(rows, usage(baseline_ids) if baseline_ids else [], release)
     extra |= signals(baseline_ids) if baseline_ids else {}
@@ -952,8 +996,7 @@ def judge(a, spark, mlflow, F) -> dict:
     cand, base = per_task(counted(rows), hacked), per_task(counted(baseline), hacked)
     # The suite's profile (suites/<name>.profile.yaml next to the suite file): work types with weights, anchors and thresholds. Without one
     # every task weighs the same and the stable-task rule covers every task, as before profiles existed.
-    profile_path = Path(a.code_dir) / Path(rows[0].suite).with_suffix(".profile.yaml") if a.code_dir and (rows[0].suite or "").endswith(".yaml") else None
-    profile = load_profile(profile_path) if profile_path and profile_path.is_file() else {}
+    profile_path, profile = suite_profile(a.code_dir, rows[0].suite)
     # A canary is judged on its own (any passing trial is Broken, whatever else is wrong with it), and it stays out of the differences,
     # the stable-task rule, the work types and pass@1, where an impossible task would only add a zero.
     canaries = canaries_of(profile, set(cand) | set(base))
@@ -971,6 +1014,8 @@ def judge(a, spark, mlflow, F) -> dict:
     anchors = anchors_of(profile, set(cand) | set(base))
     stable_broken = stable_failures(judged, judged_base, anchors) if base else []
     reasons = []
+    if not a.code_dir and (rows[0].suite or "").endswith(".yaml"):
+        reasons.append("no --code-dir: the suite's profile isn't read, so no canary is checked, in this run or its baselines")
     if unassigned and work_types:
         reasons.append(f"the profile assigns no work type to {', '.join(unassigned)} (counted as 'unassigned' in the breakdown)")
     if profile.get("work_types") and not work_types:
@@ -1013,9 +1058,11 @@ def judge(a, spark, mlflow, F) -> dict:
     valid = sum(n for _, n in cand.values())
     card_labels = {
         "card.verdict": card["rung"], "card.better": "true" if card["better"] else "false",
-        "card.broken": "; ".join(r for r in card["reasons"] if card["rung"] == "broken") or "no",
+        "card.broken": "; ".join(card["broken"]) if card["rung"] == "broken" else "no",
+        # Above Worse the ladder stopped before Worse was checked, so "not shown" would read as "no decline" (PR-K rows 3 and 7).
         "card.worse": next((r for r in card["reasons"] if card["rung"] == "worse"), None)
-        or (f"not shown (sign-flip p = {card['signflip_p']:.3g}; the 95% interval's lower bound is {stats['ci_low']:+.1%})"
+        or (f"{'not reached: ' + card['rung'] + ' came first' if card['rung'] in ABOVE_WORSE else 'not shown'} (sign-flip p = "
+            f"{card['signflip_p']:.3g}; the 95% interval's lower bound is {stats['ci_low']:+.1%})"
             if stats and card["signflip_p"] is not None else "not judged"),
         "card.costs_more": "; ".join(costs_more) or "no rise in input tokens per trial",
         "card.tested": f"{valid} of {planned} planned trials valid" if planned else f"{valid} valid trials",
CAP_KIT_ORACLE_PATCH_EOF
