`reversed()` of an empty `more_itertools.numeric_range` raises instead of producing an empty iterator: `list(reversed(numeric_range(0)))` should be `[]` but fails with `IndexError`. Reversing a non-empty range must keep its current results.

The repository is in /app.
