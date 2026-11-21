#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/recipes.py b/more_itertools/recipes.py
index 450d5fc..f9cd526 100644
--- a/more_itertools/recipes.py
+++ b/more_itertools/recipes.py
@@ -33,7 +33,7 @@ from itertools import (
     zip_longest,
 )
 from math import prod, comb, isqrt, gcd
-from operator import mul, is_, not_, itemgetter, getitem, index
+from operator import mul, getitem, index, is_, itemgetter, not_, truediv
 from random import randrange, sample, choice, shuffle
 from sys import hexversion
 
@@ -74,6 +74,7 @@ __all__ = [
     'random_product',
     'repeatfunc',
     'roundrobin',
+    'running_mean',
     'running_median',
     'sieve',
     'sliding_window',
@@ -1395,6 +1396,21 @@ def running_median(iterable, *, maxlen=None):
     return _running_median_minheap_and_maxheap(iterator)  # pragma: no cover
 
 
+def running_mean(iterable):
+    """Yield the average of all values seen so far.
+
+    >>> iterable = [100, 200, 600]
+    >>> all_means = running_mean(iterable)
+    >>> next(all_means)
+    100.0
+    >>> next(all_means)
+    150.0
+    >>> next(all_means)
+    300.0
+    """
+    return map(truediv, accumulate(iterable), count(1))
+
+
 def random_derangement(iterable):
     """Return a random derangement of elements in the iterable.
 
diff --git a/more_itertools/recipes.pyi b/more_itertools/recipes.pyi
index a4c7df1..76d2aa1 100644
--- a/more_itertools/recipes.pyi
+++ b/more_itertools/recipes.pyi
@@ -49,6 +49,7 @@ __all__ = [
     'random_product',
     'repeatfunc',
     'roundrobin',
+    'running_mean',
     'running_median',
     'sieve',
     'sliding_window',
@@ -199,6 +200,7 @@ def _strong_probable_prime(n: int, base: int) -> bool: ...
 def is_prime(n: int) -> bool: ...
 def loops(n: int) -> Iterator[None]: ...
 def multinomial(*counts: int) -> int: ...
+def running_mean(iterable: Iterable[_NumberT]) -> Iterator[_NumberT]: ...
 def running_median(
     iterable: Iterable[_NumberT], *, maxlen: int | None = ...
 ) -> Iterator[_NumberT]: ...
PATCH
