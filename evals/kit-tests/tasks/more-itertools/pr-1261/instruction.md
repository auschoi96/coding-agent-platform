`more_itertools.combination_with_replacement_index(element, iterable)` gives wrong results when the values include `None`. For every `element` produced by `itertools.combinations_with_replacement(iterable, r)`, with an `iterable` such as `[None, 1, 2]`, `[1, None, 2]` or `[None, 1, None]`, it should return the index at which that element first appears, also when both arguments are passed as iterators. An `element` that is not such a combination, for example `(None,)` for `[1, 2]` or `(None, 2)` for `[1, None]`, must raise `ValueError`.

The repository is in /app.
