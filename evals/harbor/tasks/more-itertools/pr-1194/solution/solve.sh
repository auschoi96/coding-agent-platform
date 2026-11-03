#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/recipes.py b/more_itertools/recipes.py
index ce22bdc..5c2b4bc 100644
--- a/more_itertools/recipes.py
+++ b/more_itertools/recipes.py
@@ -152,6 +152,9 @@ def tail(n, iterable):
     ['E', 'F', 'G']
 
     """
+    if n < 0:
+        raise ValueError('n must be at least 0')
+
     try:
         size = len(iterable)
     except TypeError:
PATCH
