#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/discounts.py
+++ b/billing/discounts.py
@@ -3,8 +3,12 @@
 
 
 def apply_discount(invoice, code):
-    """Take code's percentage off invoice.total_cents."""
+    """Take code's percentage off invoice.total_cents, once per code and invoice."""
     if code not in CODES:
         raise KeyError(code)
+    applied = getattr(invoice, "applied_codes", set())
+    if code in applied:
+        return invoice
     invoice.total_cents -= invoice.total_cents * CODES[code] // 100
+    invoice.applied_codes = applied | {code}
     return invoice
PATCH
