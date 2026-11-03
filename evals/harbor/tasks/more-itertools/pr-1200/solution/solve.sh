#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index c414a7c..def50d8 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -1534,6 +1534,9 @@ def sliced(seq, n, strict=False):
     For non-sliceable iterables, see :func:`chunked`.
 
     """
+    if n < 0:
+        raise ValueError('n must be at least 0')
+
     iterator = takewhile(len, (seq[i : i + n] for i in count(0, n)))
     if strict:
 
PATCH
