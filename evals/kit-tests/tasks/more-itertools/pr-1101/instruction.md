`more_itertools.extract(iterable, indices)` reads all of *indices* before it yields anything, so the indices must be finite. Add a
keyword-only option `monotonic` (default `False`, which keeps today's behavior).

With `monotonic=True` the indices must be non-decreasing, and they are consumed lazily, so they may be infinite: yielding each value
consumes only the next index from *indices*, and *iterable* only up to that index, nothing beyond it. An index past the end of
*iterable* raises `IndexError`; a negative index, or one smaller than the index before it, raises `ValueError`.

The repository is in /app.
