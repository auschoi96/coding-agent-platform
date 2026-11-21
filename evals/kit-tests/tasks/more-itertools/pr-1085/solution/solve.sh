#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index 301a793..4029be5 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -5011,7 +5011,7 @@ def filter_map(func, iterable):
             yield y
 
 
-def powerset_of_sets(iterable):
+def powerset_of_sets(iterable, *, baseset=set):
     """Yields all possible subsets of the iterable.
 
         >>> list(powerset_of_sets([1, 2, 3]))  # doctest: +SKIP
@@ -5021,11 +5021,14 @@ def powerset_of_sets(iterable):
 
     :func:`powerset_of_sets` takes care to minimize the number
     of hash operations performed.
+
+    The *baseset* parameter determines what kind of sets are
+    constructed, either *set* or *frozenset*.
     """
     sets = tuple(dict.fromkeys(map(frozenset, zip(iterable))))
+    union = baseset().union
     return chain.from_iterable(
-        starmap(set().union, combinations(sets, r))
-        for r in range(len(sets) + 1)
+        starmap(union, combinations(sets, r)) for r in range(len(sets) + 1)
     )
 
 
diff --git a/more_itertools/more.pyi b/more_itertools/more.pyi
index 710336c..9ef1ddf 100644
--- a/more_itertools/more.pyi
+++ b/more_itertools/more.pyi
@@ -884,7 +884,9 @@ def filter_map(
     func: Callable[[_T], _V | None],
     iterable: Iterable[_T],
 ) -> Iterator[_V]: ...
-def powerset_of_sets(iterable: Iterable[_T]) -> Iterator[set[_T]]: ...
+def powerset_of_sets(
+    iterable: Iterable[_T], *, baseset: type = ...
+) -> Iterator[set[_T]] | Iterator[frozenset[_T]]: ...
 def join_mappings(
     **field_to_map: Mapping[_T, _V],
 ) -> dict[_T, dict[str, _V]]: ...
PATCH
