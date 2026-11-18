`more_itertools.chunked(iterable, n)` with a negative `n` fails with a confusing error from inside `itertools.islice`: `list(chunked([1, 2, 3], -1))` raises `ValueError: Stop argument for islice() must be None or an integer: 0 <= x <= sys.maxsize`. Like `sliced()` and `tail()`, it should raise `ValueError('n must be at least 0')` for a negative `n`. `n=None` (one chunk with everything) and `n=0` (no chunks) must keep their current behavior.

The repository is in /app.
