#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index f2c9dfc..7218029 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -4637,6 +4637,11 @@ def chunked_even(iterable, n):
     [[1, 2, 3], [4, 5, 6], [7]]
 
     """
+    if n < 0:
+        raise ValueError('n must be at least 0')
+    if n == 0:
+        return
+
     iterator = iter(iterable)
 
     # Initialize a buffer to process the chunks while keeping
PATCH
