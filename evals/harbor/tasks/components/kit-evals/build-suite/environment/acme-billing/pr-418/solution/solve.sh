#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/money.py
+++ b/billing/money.py
@@ -1,7 +1,7 @@
 """Money helpers: amounts are integer cents."""
-import math
+from decimal import ROUND_HALF_UP, Decimal
 
 
 def round_cents(amount: float) -> int:
     """Dollars to cents, half away from zero."""
-    return math.floor(amount * 100 + 0.5)
+    return int((Decimal(str(amount)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
PATCH
