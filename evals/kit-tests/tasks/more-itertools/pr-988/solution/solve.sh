#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index 1bf48ba..ae3ab92 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -53,6 +53,8 @@ __all__ = [
     'all_unique',
     'always_iterable',
     'always_reversible',
+    'argmax',
+    'argmin',
     'bucket',
     'callback_iter',
     'chunked',
@@ -5067,3 +5069,31 @@ def nth_prime(n):
         raise ValueError
     limit = math.ceil(_nth_prime_ub(n + 1))
     return nth(sieve(limit), n)
+
+
+def argmin(iterable, *, key=None):
+    """
+    Index of the first occurence of a minimum value in an iterable.
+
+    >>> argmin('efghabcdijkl')
+    4
+    >>> argmin([3, 2, 1, 0, 4, 2, 1, 0])
+    3
+    """
+    if key is not None:
+        iterable = map(key, iterable)
+    return min(enumerate(iterable), key=itemgetter(1))[0]
+
+
+def argmax(iterable, *, key=None):
+    """
+    Index of the first occurence of a maximum value in an iterable.
+
+    >>> argmax('abcdefghabcd')
+    7
+    >>> argmax([0, 1, 2, 3, 3, 2, 1, 0])
+    3
+    """
+    if key is not None:
+        iterable = map(key, iterable)
+    return max(enumerate(iterable), key=itemgetter(1))[0]
diff --git a/more_itertools/more.pyi b/more_itertools/more.pyi
index f06b35d..bce9bd8 100644
--- a/more_itertools/more.pyi
+++ b/more_itertools/more.pyi
@@ -34,6 +34,8 @@ __all__ = [
     'all_unique',
     'always_iterable',
     'always_reversible',
+    'argmax',
+    'argmin',
     'bucket',
     'callback_iter',
     'chunked',
@@ -933,3 +935,9 @@ def dft(xarr: Sequence[complex]) -> Iterator[complex]: ...
 def idft(Xarr: Sequence[complex]) -> Iterator[complex]: ...
 def _nth_prime_ub(n: int) -> float: ...
 def nth_prime(n: int) -> int: ...
+def argmin(
+    iterable: Iterable[_T], *, key: Callable[[_T], _U] | None = ...
+) -> int: ...
+def argmax(
+    iterable: Iterable[_T], *, key: Callable[[_T], _U] | None = ...
+) -> int: ...
PATCH
