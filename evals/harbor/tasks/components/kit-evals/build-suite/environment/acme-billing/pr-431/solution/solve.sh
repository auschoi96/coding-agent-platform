#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/plans.py
+++ b/billing/plans.py
@@ -7,3 +7,17 @@
     name: str
     flat_cents: int = 0
     tiers: list = field(default_factory=list)
+
+    def price_for(self, units: int) -> int:
+        """Total in cents: each unit at its tier's price; tiers are (up_to, cents_per_unit), the last up_to may be None."""
+        if units < 0:
+            raise ValueError("units must not be negative")
+        total, start = 0, 0
+        for up_to, cents in self.tiers:
+            end = units if up_to is None else min(units, up_to)
+            if end > start:
+                total += (end - start) * cents
+            if up_to is None or units <= up_to:
+                break
+            start = up_to
+        return total
PATCH
