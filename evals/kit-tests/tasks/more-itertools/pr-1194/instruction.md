`more_itertools.tail(n, iterable)` is inconsistent for a negative `n`: with an iterator, `list(tail(-1, iter('ABCDEFG')))` raises `ValueError`, but with a sized iterable such as the string `'ABCDEFG'` it silently returns nothing. A negative `n` should raise `ValueError` for every kind of iterable.

The repository is in /app.
