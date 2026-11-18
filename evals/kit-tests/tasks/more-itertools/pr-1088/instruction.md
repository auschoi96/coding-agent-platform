`more_itertools.exactly_n(iterable, n)` is inconsistent for negative `n`: `exactly_n([], -1)` returns `False`, but `exactly_n([], -10)` and `exactly_n([True], -10)` raise `ValueError`. No iterable has a negative number of true items, so `exactly_n` should return `False` for every negative `n`. Its results for `n >= 0` must not change.

The repository is in /app.
