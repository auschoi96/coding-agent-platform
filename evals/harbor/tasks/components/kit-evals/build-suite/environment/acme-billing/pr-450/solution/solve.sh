#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/export.py
+++ b/billing/export.py
@@ -1 +1,13 @@
 """Invoice exports."""
+import csv
+import io
+
+
+def to_csv(invoices) -> str:
+    """number,customer,issued,total_cents; one line per invoice, quoted as RFC 4180 says."""
+    out = io.StringIO()
+    w = csv.writer(out, lineterminator="\r\n")
+    w.writerow(["number", "customer", "issued", "total_cents"])
+    for inv in invoices:
+        w.writerow([inv.number, inv.customer, inv.issued.isoformat(), inv.total_cents])
+    return out.getvalue()
PATCH
