#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/recipes.py b/more_itertools/recipes.py
index b56c0c1..cc043b0 100644
--- a/more_itertools/recipes.py
+++ b/more_itertools/recipes.py
@@ -646,24 +646,16 @@ def nth_combination(iterable, r, index):
         >>> nth_combination(range(5), 3, 5)
         (0, 3, 4)
 
-    ``ValueError`` will be raised If *r* is negative or greater than the length
-    of *iterable*.
+    ``ValueError`` will be raised If *r* is negative.
     ``IndexError`` will be raised if the given *index* is invalid.
     """
     pool = tuple(iterable)
     n = len(pool)
-    if (r < 0) or (r > n):
-        raise ValueError
-
-    c = 1
-    k = min(r, n - r)
-    for i in range(1, k + 1):
-        c = c * (n - k + i) // i
+    c = comb(n, r)
 
     if index < 0:
         index += c
-
-    if (index < 0) or (index >= c):
+    if not 0 <= index < c:
         raise IndexError
 
     result = []
PATCH
