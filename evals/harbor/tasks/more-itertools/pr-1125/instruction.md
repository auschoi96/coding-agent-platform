`more_itertools.gray_product` and `more_itertools.partial_product` mishandle the `repeat` keyword when the input iterables are iterators: `list(gray_product(iter('abc'), iter('def'), repeat=2))` should equal `list(gray_product('abc', 'def', repeat=2))`, and the same holds for `partial_product`, but with iterators the results are wrong or the call fails. Make `repeat` work for any iterables, as in `itertools.product`.

The repository is in /app.
