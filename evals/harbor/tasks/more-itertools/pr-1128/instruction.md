Slicing a `more_itertools.numeric_range` with a negative step returns an empty range. With `nr = numeric_range(0, 10, 2)`, `list(nr[::-1])` is `[]`, although `list(reversed(nr))` is `[8, 6, 4, 2, 0]`. A slice of a `numeric_range` should be a `numeric_range` holding the same items as the same slice of `list(nr)`, for any start, stop and step, including negative steps and ranges of floats.

The repository is in /app.
