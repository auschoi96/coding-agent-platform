#!/bin/bash
# The pull request's own code change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'CAP_KIT_ORACLE_PATCH_EOF'
diff --git a/evals/harbor/gate.py b/evals/harbor/gate.py
index 9845c17..75632af 100644
--- a/evals/harbor/gate.py
+++ b/evals/harbor/gate.py
@@ -25,7 +25,7 @@ The verdict is the ladder (docs/plan.md M16 §3.2), first match wins, over one l
   tasks come from each task's record). One failure of 5 isn't enough: at the canary's ~99% pass rate it would flag roughly one night in
   four by chance across its 6 tasks;
 - Worse: the exact sign-flip test of the per-task differences gives p < 0.05 (one-sided; it needs 5 tasks that differ), or the whole 95%
-  t-interval is below 0, so the interval and the verdict always agree;
+  t-interval is below 0 with 5 tasks that differ, or with fewer and a drop of at least the margin (10 points without one; BIG_DROP);
 - Inconclusive: the 95% t-interval can't rule out a drop larger than the suite profile's margin;
 - No breakage (amber): a regression suite (profile kind: regression), or no margin set, so quality isn't judged;
 - Safe: the interval rules out a drop larger than the margin; Better when the whole interval is above 0.
@@ -67,6 +67,11 @@ SIGNALS = ("variant", "labels", "initial_context_tokens", "agent_steps", "tool_c
 
 STABLE_MIN = 3
 STABLE_FAILS = 2
+# On fewer than 5 differing tasks an interval wholly below 0 is Worse only for a drop of at least the margin, or BIG_DROP without one:
+# the replay of recorded calibrated nights (docs/evidence/m16-gate.md) put the interval below 0 on about 1 unchanged night in 100 when
+# the near-zero tasks dipped together. What it gives up: a drop smaller than the margin on fewer than 5 tasks reads Safe or
+# Inconclusive, not Worse. BIG_DROP (no margin) wasn't replayed on a multi-task suite without a margin.
+BIG_DROP = 0.10
 MIN_VALID = 0.8
 Z_95, Z_80 = 1.959964, 0.841621
 # The 97.5% quantile of Student's t for 1 to 100 degrees of freedom, from scipy 1.18.1 (scipy.stats.t.ppf(0.975, df)), so the eval
@@ -185,8 +190,9 @@ def ladder(*, gaps: list[str], has_baseline: bool, hack_trials: int, stable_brok
     if nonzero >= 5 and p < ALPHA:
         return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (sign-flip p = {p:.3g}, {nonzero} tasks differ; {span})")
     # The interval and the verdict must agree (the PR-J statistics notes): a 95% interval wholly below zero is Worse, which also covers a
-    # drop on fewer than 5 tasks that the sign-flip test can't reach.
-    if stats["ci_high"] < 0:
+    # drop on fewer than 5 tasks that the sign-flip test can't reach, when that drop is at least the margin (BIG_DROP without one).
+    big = stats["delta"] <= -(margin if margin is not None else BIG_DROP) + 1e-9
+    if stats["ci_high"] < 0 and (nonzero >= 5 or big):
         return done("worse", f"pass@1 {stats['delta']:+.1%} on {len(d)} tasks: worse (the whole 95% interval is below 0; sign-flip p = "
                              f"{p:.3g}, {nonzero} tasks differ; {span})")
     if nonzero < 5:
CAP_KIT_ORACLE_PATCH_EOF
