#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index 2229563..eec094f 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -4414,9 +4414,11 @@ def value_chain(*args):
             yield value
             continue
         try:
-            yield from value
+            it = iter(value)
         except TypeError:
             yield value
+        else:
+            yield from it
 
 
 def product_index(element, *iterables, repeat=1):
PATCH
