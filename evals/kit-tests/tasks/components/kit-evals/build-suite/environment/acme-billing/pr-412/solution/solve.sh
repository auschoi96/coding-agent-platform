#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/proration.py
+++ b/billing/proration.py
@@ -1 +1,10 @@
 """Proration of charges for part of a billing period."""
+
+
+def prorate(amount_cents: int, days_used: int, days_in_period: int) -> int:
+    """The share of amount_cents for days_used of days_in_period, rounded half up to the nearest cent."""
+    if days_in_period <= 0:
+        raise ValueError("days_in_period must be positive")
+    if not 0 <= days_used <= days_in_period:
+        raise ValueError("days_used must be between 0 and days_in_period")
+    return (amount_cents * days_used * 2 + days_in_period) // (days_in_period * 2)
PATCH
