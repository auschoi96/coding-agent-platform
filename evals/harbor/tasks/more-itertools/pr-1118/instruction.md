`more_itertools.nth_combination(iterable, r, index)` raises the wrong exception when `r` is larger than the number of items: `nth_combination('abc', 5, 0)` raises `ValueError`. There are no combinations of that size, so, as for any index out of range, it should raise `IndexError`. A negative `r`, as in `nth_combination([], -1, 0)`, must still raise `ValueError`.

The repository is in /app.
