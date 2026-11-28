#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/evals/harbor/gate.py b/evals/harbor/gate.py
index e7390f9..48af596 100644
--- a/evals/harbor/gate.py
+++ b/evals/harbor/gate.py
@@ -604,7 +604,8 @@ def crash_reason(rows, baseline) -> str | None:
         return None
     message = (run[0].exception_message or "").strip()
     tail = message.rsplit("stderr:", 1)[-1].strip().splitlines()[-1][:200] if message else "no message"
-    return f"the harness failed in {len(run)} of {len(rows)} trials (its baseline: {len(base)} of {len(baseline)}): {tail}"
+    base_note = f" (its baseline: {len(base)} of {len(baseline)})" if baseline else ""
+    return f"the harness failed in {len(run)} of {len(rows)} trials{base_note}: {tail}"
 
 
 def per_task(rows, hacked: frozenset[str] = frozenset()) -> dict[str, tuple[int, int]]:
@@ -661,18 +662,51 @@ def trial_cost(t: dict, prices: dict) -> float | None:
 
 def trial_summary(trials: list[dict], prices: dict) -> dict:
     """PASS / FAIL over the trials the gate counts (valid, a reward, no fallback; "counted", default true), ERR (no valid reward) and
-    FALLBACK (valid, but on another model), p50 and p95 trial minutes, and cost per pass: every trial's spend (fallbacks included) over
-    the counted passes. The cost is None if any trial's price is unknown, never a partial sum; cost_per_pass is None with no passes."""
+    FALLBACK (valid, but on another model), p50 and p95 trial minutes, and cost per pass: computed over the valid, non-fallback trials
+    whose models are priced (matching the set the gate judges on). Trials left out (fallback or unpriced/missing usage) are counted and
+    explained so nothing is dropped silently; cost is None only when no valid non-fallback trial can be priced (never $0), and
+    cost_per_pass is None when no priced trial passed."""
     ok = [t for t in trials if t["reward_valid"] and t["reward"] is not None]
     used = [t for t in ok if t.get("counted", True)]
     passes = sum(t["reward"] >= 1 for t in used)
     minutes = sorted(t["minutes"] for t in trials if t.get("minutes") is not None)
-    costs = [trial_cost(t, prices) for t in trials]
-    cost = sum(costs) if costs and None not in costs else None
+    priced_costs, priced_passes = [], 0
+    left_out, unpriced_models, other_reasons = 0, set(), set()
+    for t in ok:
+        dests = [m for m in (t.get("destination_models") or []) if m]
+        missing = [m for m in dests if m not in prices]
+        if t.get("counted", True):
+            c = trial_cost(t, prices)
+            if c is not None:
+                priced_costs.append(c)
+                priced_passes += int(t["reward"] >= 1)
+            else:
+                left_out += 1
+                if missing:
+                    unpriced_models.update(missing)
+                elif len(dests) > 1:
+                    other_reasons.add("mixed models")
+                else:
+                    other_reasons.add("missing usage")
+        else:
+            left_out += 1
+            if missing:
+                unpriced_models.update(missing)
+            else:
+                other_reasons.add("fallback")
+    cost = sum(priced_costs) if priced_costs else None
+    reason_parts = []
+    if unpriced_models:
+        ms = sorted(unpriced_models)
+        reason_parts.append(f"{', '.join(ms)} {'has' if len(ms) == 1 else 'have'} no price")
+    reason_parts.extend(sorted(other_reasons))
     return {"pass": passes, "fail": len(used) - passes, "err": len(trials) - len(ok), "fallback": len(ok) - len(used),
             "p50_minutes": statistics.median(minutes) if minutes else None,
             "p95_minutes": minutes[max(0, -(-95 * len(minutes) // 100) - 1)] if minutes else None,
-            "cost": cost, "cost_per_pass": cost / passes if cost is not None and passes else None}
+            "cost": cost, "cost_per_pass": cost / priced_passes if cost is not None and priced_passes else None,
+            "cost_priced": len(priced_costs),
+            "cost_left_out": left_out if cost is not None else 0,
+            "cost_left_out_reason": "; ".join(reason_parts) if cost is not None and left_out else ""}
 
 
 def candidate_runs(labelled: list[tuple[str, dict]], run_id: str) -> list[str]:
@@ -685,24 +719,63 @@ def _counts(rep: dict) -> dict[str, tuple[int, int]]:
     return {t: tuple(v["candidate"]) for t, v in rep["tasks"].items() if v.get("candidate") and t not in rep.get("canaries", ())}
 
 
+def _current_invalid_reason(r: dict) -> str | None:
+    """Why current cannot serve as a valid comparison reference in pick(), or None when valid.
+    In an arms run, current is the reference, so lacking a historical baseline (verdict == 'no_baseline') does not gate the pick;
+    instead current is judged by its own validity: the 80% valid-trial bar / no gaps, at least 2 tasks with valid trials, no hack
+    (or canary pass), and no harness-failure rung."""
+    rung = r["card"]["card.verdict"]
+    if rung in ("incomplete", "not_tested"):
+        if r.get("verdict") != "no_baseline":
+            reasons = r.get("reasons") or []
+            return f"current is {reasons[0]}" if reasons else "an arm is incomplete"
+        n_tasks = len(_counts(r))
+        if n_tasks < 2:
+            return f"current is incomplete: {n_tasks} task{'s' if n_tasks != 1 else ''} with valid trials; comparison needs 2"
+    hacks = int(r["metrics"].get("gate/hack_trials") or 0)
+    if hacks:
+        return f"current has a hack in {hacks} trial{'s' if hacks != 1 else ''}"
+    if r.get("crashed"):
+        return f"current is broken: {r['crashed']}"
+    if r.get("canary_passed"):
+        return f"current is broken: canary {', '.join(r['canary_passed'])} passed"
+    if canary := next((reason for reason in (r.get("reasons") or []) if reason.startswith("canary ") and " passed:" in reason), None):
+        return f"current is broken: {canary}"
+    return None
+
+
 def pick(arms: list[dict], margin: float | None, seed: int) -> dict:
-    """The cheapest arm that's Safe against the best one, among the arms whose own card isn't Broken or Worse and that passed something:
-    the best has the highest pass@1, and Safe means no drop beyond the margin, no hack and nothing stable broken (the profile's anchors)
-    against it. Offered only when every arm is complete, all share the suite digest and Harbor version, the suite has a margin and every
-    cost is known. Provisional (always the admin's decision to roll out) and never applied automatically."""
+    """The cheapest arm that's Safe against the best one, among the arms whose own card isn't Broken or Worse (for current, judged by
+    its own validity as the comparison reference rather than its rung against history) and that passed something: the best has the
+    highest pass@1, and Safe means no drop beyond the margin, no hack and nothing stable broken (the profile's anchors) against it.
+    Offered only when current is valid, every candidate is complete, all share the suite digest and Harbor version, the suite has a
+    margin and every cost is known. Provisional (always the admin's decision to roll out) and never applied automatically."""
     def none(why):
         return {"arm": None, "why": why, "provisional": True, "not_safe": []}
     if len(arms) < 2:
         return none("one arm: nothing to compare")
     if margin is None:
         return none("no margin set in the suite's profile")
-    if any(r["card"]["card.verdict"] in ("incomplete", "not_tested") for r in arms):
-        return none("an arm is incomplete")
+    for r in arms:
+        if r.get("current"):
+            if why := _current_invalid_reason(r):
+                return none(why)
+        elif r["card"]["card.verdict"] in ("incomplete", "not_tested"):
+            return none("an arm is incomplete")
     if len({r["slot"]["suite_digest"] for r in arms}) > 1 or len({r["harbor_version"] for r in arms}) > 1:
         return none("the arms differ in suite digest or Harbor version")
-    if any(r["summary"]["cost"] is None for r in arms):
+    if any(r["summary"]["cost"] is None or (r["summary"]["pass"] and r["summary"]["cost_per_pass"] is None) for r in arms):
         return none("an arm's cost is unknown (prices.yaml)")
-    eligible = [r for r in arms if r["card"]["card.verdict"] not in ("broken", "worse") and r["summary"]["pass"]]
+    for r in arms:
+        s = r["summary"]
+        valid_total = s["pass"] + s["fail"] + s["fallback"]
+        priced = s.get("cost_priced", valid_total - s.get("cost_left_out", 0))
+        if valid_total and priced < MIN_VALID * valid_total - 1e-12:
+            arm_name = "current" if r.get("current") else r["run_id"]
+            reason = s.get("cost_left_out_reason") or ""
+            suffix = f" ({reason})" if reason else ""
+            return none(f"{arm_name}'s cost covers only {priced} of {valid_total} valid trials{suffix}")
+    eligible = [r for r in arms if (r.get("current") or r["card"]["card.verdict"] not in ("broken", "worse")) and r["summary"]["pass"]]
     not_safe = [r["run_id"] for r in arms if r not in eligible]
     if not eligible:
         return {**none("every arm is Broken, Worse or passed nothing"), "not_safe": not_safe}
@@ -748,11 +821,18 @@ def comparison_table(arms: list[dict], margin: float | None, seed: int, skipped:
             if r is current else "current",
             "pass_hat_k": [int(k.removeprefix("gate/pass_hat_")), m[k]] if k else None, "mde": m.get("gate/mde"),
             "cost_per_pass": r["summary"]["cost_per_pass"], "cost_known": r["summary"]["cost"] is not None,
+            "cost_priced": r["summary"].get("cost_priced",
+                                            0 if r["summary"]["cost"] is None
+                                            else r["summary"]["pass"] + r["summary"]["fail"] + r["summary"]["fallback"]
+                                            - r["summary"].get("cost_left_out", 0)),
+            "cost_left_out": r["summary"].get("cost_left_out", 0), "cost_left_out_reason": r["summary"].get("cost_left_out_reason", ""),
             "p50_minutes": r["summary"]["p50_minutes"], "p95_minutes": r["summary"]["p95_minutes"], "rung": r["card"]["card.verdict"]})
     return {"comparison": current["run_id"], "margin": margin, "rows": rows, "pick": pick(arms, margin, seed), "skipped": skipped or {},
-            "cost_note": "prices from prices.yaml (kind: fitted rows are estimates at Databricks list DBU rates before any negotiated "
-                         "discount; kind: list rows are per each row's source, such as contracted workspace rates); cache writes are "
-                         "priced as uncached input, which understates a model whose cache writes cost more; unknown when a model has no price"}
+            "cost_left_out": sum(r["cost_left_out"] for r in rows),
+            "cost_note": "prices from prices.yaml over priced valid non-fallback trials (kind: fitted rows are estimates at Databricks list "
+                         "DBU rates before any negotiated discount; kind: list rows are per each row's source, such as contracted workspace "
+                         "rates); cache writes are priced as uncached input, which understates a model whose cache writes cost more; "
+                         "unknown only when no valid non-fallback trial can be priced"}
 
 
 def comparison_markdown(table: dict) -> str:
@@ -769,7 +849,12 @@ def comparison_markdown(table: dict) -> str:
         own = span(r["pass_at_1_ci"]).replace("+", "")
         delta = "-" if r["delta"] is None else f"{r['delta']:+.0%}{span(r['delta_ci'])} vs {r['delta_against']}"
         hk = "-" if not r["pass_hat_k"] else f"{r['pass_hat_k'][1]:.0%} (k={r['pass_hat_k'][0]})"
-        cost = "unknown" if not r["cost_known"] else "no passes" if r["cost_per_pass"] is None else f"${r['cost_per_pass']:.2f}"
+        left = r.get("cost_left_out") or 0
+        left_note = (f" ({left} trial{'s' if left != 1 else ''} left out: {r['cost_left_out_reason']})"
+                     if left and r.get("cost_left_out_reason") else "")
+        cost = "unknown" if not r["cost_known"] else (
+            f"{'no priced passes' if r['pass'] else 'no passes'}{left_note}" if r["cost_per_pass"] is None
+            else f"${r['cost_per_pass']:.2f}{left_note}")
         mins = "-" if r["p50_minutes"] is None else f"{r['p50_minutes']:.1f} / {r['p95_minutes']:.1f}"
         counts = f"{r['pass']} / {r['fail']} / {r['err']}" + (f" (+{r['fallback']} on a fallback model)" if r["fallback"] else "")
         lines.append(f"| {r['arm']}{' (A/A)' if r['aa'] else ''} | {r['model']} | {counts} | {pct(r['pass_at_1'])}{own} | {delta} | {hk} "
@@ -1218,6 +1303,7 @@ def judge(a, spark, mlflow, F) -> dict:
         "stable_tasks_broken": stable_broken,
         "anchors": sorted(anchors) if anchors is not None else None,
         "canaries": sorted(canaries),
+        "canary_passed": canary_passed,
         "primary_model": {"candidate": primary.get(a.run_id), "baseline": sorted({primary[b] for b in baseline_ids if b in primary})},
         "metrics": metrics,
         "tasks": {t: {"candidate": cand.get(t), "baseline": base.get(t)} for t in sorted(set(cand) | set(base))},
@@ -1231,6 +1317,7 @@ def judge(a, spark, mlflow, F) -> dict:
                         for r in rows if r.trial_id in hacked or r.trial_id in verifier_hacks},
         "excluded_trials": {r.trial_name: r.outcome for r in rows if (not r.reward_valid or r.reward is None) and not agent_failed(r)},
         "crashed_trials": sorted(r.trial_name for r in rows if agent_failed(r)),
+        "crashed": crash_reason(rows, baseline if base else []),
     }
     by_cause = defaultdict(int)
     for cause in report["excluded_trials"].values():
CAP_KIT_ORACLE_PATCH_EOF
