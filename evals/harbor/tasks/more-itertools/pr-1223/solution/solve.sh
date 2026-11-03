#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index 7c3670a..5896d6d 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -230,6 +230,9 @@ def chunked(iterable, n, strict=False):
     list is yielded.
 
     """
+    if n is not None and n < 0:
+        raise ValueError('n must be at least 0')
+
     iterator = iter(partial(take, n, iter(iterable)), [])
     if strict:
         if n is None:
PATCH
