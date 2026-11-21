#!/bin/bash
# The pull request's own change, without its test files.
set -euo pipefail
cd /app
git apply --whitespace=nowarn <<'PATCH'
diff --git a/more_itertools/more.py b/more_itertools/more.py
index 9ee121c..16d58cf 100755
--- a/more_itertools/more.py
+++ b/more_itertools/more.py
@@ -5253,28 +5253,25 @@ def argmax(iterable, *, key=None):
     return max(enumerate(iterable), key=itemgetter(1))[0]
 
 
-def extract(iterable, indices):
-    """Yield values at the specified indices.
-
-    Example:
-
-        >>> data = 'abcdefghijklmnopqrstuvwxyz'
-        >>> list(extract(data, [7, 4, 11, 11, 14]))
-        ['h', 'e', 'l', 'l', 'o']
-
-    The *iterable* is consumed lazily and can be infinite.
-    The *indices* are consumed immediately and must be finite.
-
-    Raises ``IndexError`` if an index lies beyond the iterable.
-    Raises ``ValueError`` for negative indices.
-    """
-
-    iterator = iter(iterable)
-    index_and_position = sorted(zip(indices, count()))
+def _extract_monotonic(iterator, indices):
+    'Non-decreasing indices, lazily consumed'
+    num_read = 0
+    for index in indices:
+        advance = index - num_read
+        try:
+            value = next(islice(iterator, advance, None))
+        except ValueError:
+            if advance != -1 or index < 0:
+                raise ValueError(f'Invalid index: {index}') from None
+        except StopIteration:
+            raise IndexError(index) from None
+        else:
+            num_read += advance + 1
+        yield value
 
-    if index_and_position and index_and_position[0][0] < 0:
-        raise ValueError('Indices must be non-negative')
 
+def _extract_buffered(iterator, index_and_position):
+    'Arbitrary index order, greedily consumed'
     buffer = {}
     iterator_position = -1
     next_to_emit = 0
@@ -5285,7 +5282,7 @@ def extract(iterable, indices):
             try:
                 value = next(islice(iterator, advance - 1, None))
             except StopIteration:
-                raise IndexError(index)
+                raise IndexError(index) from None
             iterator_position = index
 
         buffer[order] = value
@@ -5295,6 +5292,38 @@ def extract(iterable, indices):
             next_to_emit += 1
 
 
+def extract(iterable, indices, *, monotonic=False):
+    """Yield values at the specified indices.
+
+    Example:
+
+        >>> data = 'abcdefghijklmnopqrstuvwxyz'
+        >>> list(extract(data, [7, 4, 11, 11, 14]))
+        ['h', 'e', 'l', 'l', 'o']
+
+    The *iterable* is consumed lazily and can be infinite.
+
+    When *monotonic* is false, the *indices* are consumed immediately
+    and must be finite. When *monotonic* is true, *indices* are consumed
+    lazily and can be infinite but must be non-decreasing.
+
+    Raises ``IndexError`` if an index lies beyond the iterable.
+    Raises ``ValueError`` for a negative index or for a decreasing
+    index when *monotonic* is true.
+    """
+
+    iterator = iter(iterable)
+    indices = iter(indices)
+
+    if monotonic:
+        return _extract_monotonic(iterator, indices)
+
+    index_and_position = sorted(zip(indices, count()))
+    if index_and_position and index_and_position[0][0] < 0:
+        raise ValueError('Indices must be non-negative')
+    return _extract_buffered(iterator, index_and_position)
+
+
 class serialize:
     """Wrap a non-concurrent iterator with a lock to enforce sequential access.
 
diff --git a/more_itertools/more.pyi b/more_itertools/more.pyi
index 496fd68..765ab28 100644
--- a/more_itertools/more.pyi
+++ b/more_itertools/more.pyi
@@ -909,7 +909,10 @@ def argmax(
     iterable: Iterable[_T], *, key: Callable[[_T], _U] | None = ...
 ) -> int: ...
 def extract(
-    iterable: Iterable[_T], indices: Iterable[int]
+    iterable: Iterable[_T],
+    indices: Iterable[int],
+    *,
+    monotonic: bool = ...,
 ) -> Iterator[_T]: ...
 
 class serialize(Generic[_T], Iterator[_T]):
PATCH
