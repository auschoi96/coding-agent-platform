Two of the `more_itertools.nth_*` functions treat a size `r` larger than the number of items as an error, unlike the itertools functions they index:

- `nth_combination_with_replacement(iterable, r, index)` raises `ValueError` when `r` is greater than the number of items, although `itertools.combinations_with_replacement('abcde', 7)` has many results. For example, `nth_combination_with_replacement('abcde', 7, 320)` should return `('c', 'd', 'e', 'e', 'e', 'e', 'e')`, and an index past the last combination should raise `IndexError`.
- `nth_permutation('abc', 5, 0)` raises `ValueError`. There are no permutations of that size, so it should raise `IndexError`, as for any index out of range.

A negative `r` must still raise `ValueError` in both.

The repository is in /app.
