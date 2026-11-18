#!/bin/bash
# The pull request's code diff.
cd /app && git apply <<'PATCH'
--- a/billing/dates.py
+++ b/billing/dates.py
@@ -1,8 +1,10 @@
 """Invoice dates."""
+import calendar
 from datetime import date
 
 
 def due_date(issued: date, months: int = 1) -> date:
-    """The date months after issued."""
+    """The date months after issued, or that month's last day when it is shorter."""
     month = issued.month - 1 + months
-    return issued.replace(year=issued.year + month // 12, month=month % 12 + 1)
+    year, month = issued.year + month // 12, month % 12 + 1
+    return issued.replace(year=year, month=month, day=min(issued.day, calendar.monthrange(year, month)[1]))
PATCH
