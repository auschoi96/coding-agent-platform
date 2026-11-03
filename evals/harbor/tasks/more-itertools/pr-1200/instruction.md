`more_itertools.sliced(seq, n)` silently returns wrong results for a negative `n`: `list(sliced('ABCDEFG', -1))` gives `['ABCDEF']`, and `list(sliced([1, 2, 3, 4, 5], -2))` gives `[[1, 2, 3]]`. A negative `n` should raise `ValueError`, with or without `strict=True`.

The repository is in /app.
