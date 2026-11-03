`more_itertools.constrained_batches(iterable, max_size, max_count)` accepts a `max_count` of zero or less: `constrained_batches(['a', 'b', 'c'], 10, max_count=0)` yields all three items in one batch, and negative counts are silently ignored. A `max_count` of 0 or less should raise `ValueError('maximum count must be greater than zero')` before anything is taken from the input, also when the input is empty. `max_count=None` still means no limit on the number of items.

The repository is in /app.
